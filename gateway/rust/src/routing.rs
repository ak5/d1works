use crate::sql::Statement;
use serde::Deserialize;
use sqlite3_parser::{
    Bump, FallibleIterator,
    ast::{fmt::ToTokens, *},
    lexer::{
        Scanner,
        sql::{Parser, TokenType::*, Tokenizer},
    },
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::{Display, Formatter},
};

type Checked<T> = Result<T, &'static str>;
type Tables = BTreeMap<String, Vec<String>>;
const UNSUPPORTED: &str = "Unsupported tenant SQL";
const INVALID: &str = "Invalid tenant SQL";
const HIDDEN: &str = "Private tenant column";
pub const DENIED: &str = "Permission denied";
pub const INVALID_READ: &str = "Invalid read permissions";
pub const INVALID_ROLES: &str = "Invalid service roles";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Routes {
    tenants: Option<BTreeMap<String, String>>,
    registry_version: Option<u32>,
    tables: Tables,
    #[serde(default)]
    read_only: BTreeSet<String>,
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub async fn scope(
    env: &worker::Env,
    tenant: &str,
    statements: &mut [Statement],
) -> worker::Result<String> {
    if !valid_id(tenant) {
        return Err("Invalid tenant".into());
    }
    let config = env
        .var("D1WORKS_ROUTES")
        .map_err(|_| "Missing tenant routes")?;
    let routes: Routes =
        serde_json::from_str(&config.to_string()).map_err(|_| "Invalid tenant routes")?;
    let binding = match (routes.tenants, routes.registry_version) {
        (Some(mut map), None) => map.remove(tenant),
        (None, Some(version)) if version > 0 => {
            env.d1("DB")?
                .prepare(
                    "SELECT CASE WHEN s.version=?2 THEN t.binding ELSE '' END AS binding FROM tenants t JOIN shards s USING(binding)
             WHERE t.tenant_id=?1 AND t.status='active' AND s.status='ready'",
                )
                .bind(&[tenant.into(), version.into()])?
                .first::<String>(Some("binding"))
                .await?
        }
        _ => return Err("Expected either a route map or a registry version".into()),
    }
    .ok_or("Unknown or inactive tenant")?;
    if binding.is_empty() {
        return Err("Tenant schema mismatch".into());
    }
    if !binding
        .strip_prefix("SHARD_")
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err("Invalid shard".into());
    }
    for stmt in statements {
        rewrite(&routes.tables, &routes.read_only, tenant, stmt)?;
    }
    Ok(binding)
}

fn identifier(s: &str) -> Checked<String> {
    let name = match s.as_bytes() {
        [b'"', .., b'"'] | [96, .., 96] | [b'[', .., b']'] => &s[1..s.len() - 1],
        _ => s,
    };
    if name.is_empty()
        || name.as_bytes()[0].is_ascii_digit()
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(UNSUPPORTED);
    }
    let name = name.to_ascii_lowercase();
    if matches!(name.as_str(), "tenant_id" | "rowid" | "_rowid_" | "oid") {
        return Err(HIDDEN);
    }
    Ok(name)
}

fn table(q: &QualifiedName) -> Checked<String> {
    if q.db_name.is_some() || q.alias.is_some() {
        return Err(UNSUPPORTED);
    }
    identifier(q.name.0)
}

fn columns<'a>(tables: &'a Tables, name: &str) -> Checked<&'a [String]> {
    let fields = tables.get(name).ok_or("Unknown tenant table")?;
    if fields.is_empty() || fields.iter().any(|s| identifier(s).as_ref() != Ok(s)) {
        return Err("Invalid tenant schema");
    }
    Ok(fields)
}

fn quote(names: &[String]) -> String {
    format!("\"{}\"", names.join("\",\""))
}

// Pin the original parameter numbers before inserting predicates anywhere in the statement.
fn number(sql: &str, params: usize) -> Checked<String> {
    if sql.len() > 100_000 || sql.contains('\0') || params > 100 {
        return Err(INVALID);
    }
    let mut scanner = Scanner::new(Tokenizer::new());
    let mut out = String::with_capacity(sql.len());
    let (mut end, mut highest, mut finished, mut depth) = (0, 0usize, false, 0usize);
    for i in 0..4096 {
        let (a, token, b) = scanner.scan(sql.as_bytes()).map_err(|_| INVALID)?;
        let Some((_, kind)) = token else {
            if highest != params {
                return Err("Tenant SQL parameter count mismatch");
            }
            out.push_str(&sql[end..]);
            return Ok(out);
        };
        if finished {
            return Err("Expected one tenant statement");
        }
        if i == 0 {
            end = a;
        }
        match kind {
            TK_LP => {
                depth += 1;
                if depth > 32 {
                    return Err(UNSUPPORTED);
                }
            }
            TK_RP => depth = depth.checked_sub(1).ok_or(INVALID)?,
            TK_SEMI => finished = true,
            TK_VARIABLE => {
                let raw = sql[a..b]
                    .strip_prefix('?')
                    .ok_or("Expected positional parameters")?;
                let index = if raw.is_empty() {
                    highest + 1
                } else {
                    raw.parse().map_err(|_| INVALID)?
                };
                if index == 0 || index > params {
                    return Err("Tenant SQL parameter count mismatch");
                }
                highest = highest.max(index);
                out.push_str(&sql[end..a]);
                out.push('?');
                out.push_str(&index.to_string());
                end = b;
            }
            _ => {}
        }
    }
    Err(UNSUPPORTED)
}

struct Sql<'a, T>(&'a T);
impl<T: ToTokens> Display for Sql<'_, T> {
    fn fmt(&self, f: &mut Formatter) -> std::fmt::Result {
        self.0.to_fmt(f)
    }
}

// Shadow each logical table with its visible columns and rows. SQLite can flatten these
// projections into index lookups. This also scopes both sides of outer joins correctly.
#[derive(Default)]
struct Read<'a> {
    tables: BTreeSet<String>,
    ctes: BTreeSet<String>,
    write_fields: Option<&'a [String]>,
    no_subqueries: bool,
    depth: usize,
}

impl Read<'_> {
    fn scoped_sql(
        &self,
        input: &str,
        has_with: bool,
        source: impl Fn(&str) -> Checked<String>,
    ) -> Checked<String> {
        let mut views = Vec::new();
        for name in &self.tables {
            views.push(format!("\"{name}\" AS ({})", source(name)?));
        }
        let mut sql = format!("WITH {}", views.join(", "));
        if has_with {
            if !input
                .get(..4)
                .is_some_and(|s| s.eq_ignore_ascii_case("with"))
            {
                return Err(INVALID);
            }
            sql.push_str(", ");
            sql.push_str(&input[4..]);
        } else {
            sql.push(' ');
            sql.push_str(input);
        }
        Ok(sql)
    }

    fn field(&self, name: &str) -> Checked<()> {
        let name = identifier(name)?;
        if let Some(fields) = self.write_fields
            && !fields.contains(&name)
            && !matches!(name.as_str(), "true" | "false")
        {
            return Err("Unknown tenant column");
        }
        Ok(())
    }

    fn select(&mut self, query: &Select) -> Checked<()> {
        if self.write_fields.is_some() || self.no_subqueries {
            return Err("Subqueries in writes are unsupported");
        }
        if let Some(with) = &query.with {
            if with.recursive || self.depth > 0 {
                return Err(UNSUPPORTED);
            }
            for cte in with.ctes {
                let name = identifier(cte.tbl_name.0)?;
                self.depth += 1;
                self.select(cte.select)?;
                self.depth -= 1;
                if !self.ctes.insert(name) {
                    return Err(UNSUPPORTED);
                }
            }
        }
        self.core(&query.body.select)?;
        for part in query.body.compounds.as_deref().unwrap_or_default() {
            self.core(&part.select)?;
        }
        self.order(query.order_by)?;
        if let Some(limit) = query.limit {
            self.expr(&limit.expr)?;
            if let Some(offset) = &limit.offset {
                self.expr(offset)?;
            }
        }
        Ok(())
    }

    fn core(&mut self, query: &OneSelect) -> Checked<()> {
        let OneSelect::Select {
            columns,
            from,
            where_clause,
            group_by,
            having,
            window_clause: None,
            ..
        } = query
        else {
            return Err(UNSUPPORTED);
        };
        for column in *columns {
            if let ResultColumn::Expr(e, _) = column {
                self.expr(e)?;
            }
        }
        if let Some(source) = from {
            self.source(source.select.ok_or(INVALID)?)?;
            for join in source.joins.as_deref().unwrap_or_default() {
                self.source(&join.table)?;
                if let Some(JoinConstraint::On(e)) = &join.constraint {
                    self.expr(e)?;
                }
            }
        }
        if let Some(e) = where_clause {
            self.expr(e)?;
        }
        self.exprs(group_by.unwrap_or_default())?;
        if let Some(e) = having {
            self.expr(e)?;
        }
        Ok(())
    }

    fn source(&mut self, source: &SelectTable) -> Checked<()> {
        match source {
            SelectTable::Table(q, _, None) => {
                let name = table(q)?;
                if !self.ctes.contains(&name) {
                    self.tables.insert(name);
                }
            }
            SelectTable::Select(query, _) => {
                self.depth += 1;
                self.select(query)?;
                self.depth -= 1;
            }
            _ => return Err(UNSUPPORTED),
        }
        Ok(())
    }

    fn order(&mut self, items: Option<&[SortedColumn]>) -> Checked<()> {
        for item in items.unwrap_or_default() {
            self.expr(&item.expr)?;
        }
        Ok(())
    }

    fn exprs(&mut self, items: &[Expr]) -> Checked<()> {
        for item in items {
            self.expr(item)?;
        }
        Ok(())
    }

    fn function(&mut self, name: &Id, tail: &Option<FunctionTail>) -> Checked<()> {
        match identifier(name.0)?.as_str() {
            "count" | "sum" | "avg" | "min" | "max" | "total" | "group_concat" | "abs"
            | "round" | "floor" | "ceil" | "length" | "lower" | "upper" | "trim" | "ltrim"
            | "rtrim" | "replace" | "substr" | "substring" | "instr" | "typeof" | "hex"
            | "coalesce" | "ifnull" | "nullif" | "iif" | "datetime" | "date" | "time"
            | "strftime" | "unixepoch" | "julianday" | "json" | "json_extract" | "json_array"
            | "json_object" | "json_valid" | "json_group_array" | "json_group_object"
            | "json_set" | "json_type" | "row_number" | "rank" | "dense_rank" | "lead" | "lag" => {}
            _ => return Err("Unsupported tenant SQL function"),
        }
        if let Some(tail) = tail {
            if let Some(e) = tail.filter_clause {
                self.expr(e)?;
            }
            if let Some(over) = tail.over_clause {
                let Over::Window(w) = over else {
                    return Err(UNSUPPORTED);
                };
                if w.frame_clause.is_some() || w.base.is_some() {
                    return Err(UNSUPPORTED);
                }
                self.exprs(w.partition_by.unwrap_or_default())?;
                self.order(w.order_by)?;
            }
        }
        Ok(())
    }

    fn expr(&mut self, expr: &Expr) -> Checked<()> {
        use Expr::*;
        self.depth += 1;
        if self.depth > 64 {
            return Err(UNSUPPORTED);
        }
        match expr {
            Literal(_) | Variable(_) => (),
            Id(id) => self.field(id.0)?,
            Name(n) | Qualified(_, n) => self.field(n.0)?,
            IsNull(e) | NotNull(e) | Unary(_, e) | Collate(e, _) | Cast { expr: e, .. } => {
                self.expr(e)?
            }
            Binary(a, _, b) => {
                self.expr(a)?;
                self.expr(b)?;
            }
            Parenthesized(items) => self.exprs(items)?,
            Between {
                lhs, start, end, ..
            } => {
                self.expr(lhs)?;
                self.expr(start)?;
                self.expr(end)?;
            }
            Like {
                lhs, rhs, escape, ..
            } => {
                self.expr(lhs)?;
                self.expr(rhs)?;
                if let Some(e) = escape {
                    self.expr(e)?;
                }
            }
            Case {
                base,
                when_then_pairs,
                else_expr,
            } => {
                if let Some(e) = base {
                    self.expr(e)?;
                }
                for (a, b) in *when_then_pairs {
                    self.expr(a)?;
                    self.expr(b)?;
                }
                if let Some(e) = else_expr {
                    self.expr(e)?;
                }
            }
            InList { lhs, rhs, .. } => {
                self.expr(lhs)?;
                self.exprs(rhs.unwrap_or_default())?;
            }
            InSelect { lhs, rhs, .. } => {
                self.expr(lhs)?;
                self.select(rhs)?;
            }
            Exists(q) | Subquery(q) => self.select(q)?,
            FunctionCall {
                name,
                args,
                order_by: None,
                filter_over,
                ..
            } => {
                self.exprs(args.unwrap_or_default())?;
                self.function(name, filter_over)?;
            }
            FunctionCallStar { name, filter_over } => self.function(name, filter_over)?,
            _ => return Err(UNSUPPORTED),
        }
        self.depth -= 1;
        Ok(())
    }
}

struct Write<'a> {
    name: String,
    fields: &'a [String],
    scope: &'a str,
}

impl<'a> Write<'a> {
    fn new(tables: &'a Tables, target: &QualifiedName, scope: &'a str) -> Checked<Self> {
        let name = table(target)?;
        if name.ends_with("__history") {
            return Err("Tenant history is read only");
        }
        Ok(Self {
            fields: columns(tables, &name)?,
            name,
            scope,
        })
    }

    fn field(&self, key: &str) -> Checked<String> {
        let name = identifier(key)?;
        if !self.fields.contains(&name) {
            return Err("Unknown tenant column");
        }
        Ok(name)
    }

    fn sets(&self, items: &[Set], check: &mut Read) -> Checked<String> {
        let mut pairs = Vec::new();
        for item in items {
            if item.col_names.len() != 1 {
                return Err(UNSUPPORTED);
            }
            let key = self.field(item.col_names[0].0)?;
            check.expr(&item.expr)?;
            pairs.push(format!("\"{key}\" = {}", item.expr));
        }
        Ok(pairs.join(", "))
    }

    fn predicate(&self, filter: &Option<Expr>, check: &mut Read) -> Checked<String> {
        let mut clause = format!(" WHERE \"{}\".tenant_id = {}", self.name, self.scope);
        if let Some(e) = filter {
            check.expr(e)?;
            clause.push_str(&format!(" AND ({e})"));
        }
        Ok(clause)
    }

    fn returning(&self, columns: Option<&[ResultColumn]>, check: &mut Read) -> Checked<String> {
        let Some(columns) = columns else {
            return Ok(String::new());
        };
        let mut items = Vec::new();
        for col in columns {
            match col {
                ResultColumn::Star => items.push(quote(self.fields)),
                ResultColumn::Expr(e, _) => {
                    check.expr(e)?;
                    items.push(Sql(col).to_string());
                }
                _ => return Err(UNSUPPORTED),
            }
        }
        Ok(format!(" RETURNING {}", items.join(", ")))
    }

    fn upsert(&self, clause: &Upsert, check: &mut Read) -> Checked<String> {
        if clause.next.is_some() {
            return Err(UNSUPPORTED);
        }
        let mut sql = " ON CONFLICT".to_owned();
        if let Some(index) = &clause.index {
            if index.where_clause.is_some() {
                return Err(UNSUPPORTED);
            }
            let mut targets = Vec::new();
            for item in index.targets {
                if item.order.is_some() || item.nulls.is_some() {
                    return Err(UNSUPPORTED);
                }
                targets.push(self.field(match &item.expr {
                    Expr::Id(n) => n.0,
                    Expr::Name(n) => n.0,
                    Expr::Qualified(owner, n) if identifier(owner.0)? == self.name => n.0,
                    _ => return Err(UNSUPPORTED),
                })?);
            }
            sql.push_str(&format!(" (tenant_id, {})", quote(&targets)));
        }
        match &clause.do_clause {
            UpsertDo::Nothing => sql.push_str(" DO NOTHING"),
            UpsertDo::Set { sets, where_clause } if clause.index.is_some() => {
                sql.push_str(&format!(
                    " DO UPDATE SET {}{}",
                    self.sets(sets, check)?,
                    self.predicate(where_clause, check)?
                ));
            }
            _ => return Err(UNSUPPORTED),
        }
        Ok(sql)
    }
}

fn parse<'a>(arena: &'a Bump, input: &'a str) -> Checked<Stmt<'a>> {
    let mut parser = Parser::new(arena, input.as_bytes());
    let Some(Cmd::Stmt(command)) = parser.next().map_err(|_| INVALID)? else {
        return Err(UNSUPPORTED);
    };
    if parser.next().map_err(|_| INVALID)?.is_some() {
        return Err(UNSUPPORTED);
    }
    Ok(command)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Grants {
    read: BTreeSet<String>,
    #[serde(default, deserialize_with = "crate::protocol::scope_string")]
    scope_column: Option<String>,
    #[serde(default)]
    update: BTreeMap<String, BTreeSet<String>>,
}

impl Grants {
    fn valid(&self) -> bool {
        !self.read.is_empty()
            && self.scope_column.as_ref().is_none_or(|column| {
                self.update.is_empty()
                    && column != "__proto__"
                    && identifier(column).as_ref() == Ok(column)
            })
            && self.read.iter().all(|name| {
                identifier(name).as_ref() == Ok(name)
                    && !name.starts_with("sqlite_")
                    && !name.starts_with("_cf_")
                    && !name.starts_with("_d1works_")
                    && !matches!(
                        name.as_str(),
                        "d1_migrations" | "__drizzle_migrations" | "__proto__"
                    )
            })
            && self.update.iter().all(|(name, fields)| {
                self.read.contains(name)
                    && !name.ends_with("__history")
                    && !name.ends_with("__rollup")
                    && !fields.is_empty()
                    && fields
                        .iter()
                        .all(|field| identifier(field).as_ref() == Ok(field))
            })
    }

    fn check(&self, stmt: &Statement) -> Checked<Option<String>> {
        let input = number(&stmt.sql, stmt.params.len())?;
        let arena = Bump::new();
        let mut read = Read::default();
        match parse(&arena, &input)? {
            Stmt::Select(query) => {
                read.select(query)?;
                if !read.tables.is_subset(&self.read) || !read.ctes.is_disjoint(&self.read) {
                    return Err(DENIED);
                }
                if let Some(column) = &self.scope_column
                    && !read.tables.is_empty()
                {
                    let index = stmt.params.len() + 1;
                    // Qualify the column so a missing live column cannot become a string literal.
                    return read.scoped_sql(&input, query.with.is_some(), |name| {
                        Ok(format!(
                            r#"SELECT * FROM main."{name}" WHERE "{name}"."{column}" COLLATE BINARY = ?{index}"#
                        ))
                    }).map(Some);
                }
            }
            Stmt::Update {
                with: None,
                or_conflict: None,
                tbl_name,
                indexed: None,
                sets,
                from: None,
                where_clause: Some(filter),
                returning,
                order_by: None,
                limit: None,
            } => {
                let writable = self.update.get(&table(&tbl_name)?).ok_or(DENIED)?;
                read.no_subqueries = true;
                for set in sets {
                    if set.col_names.len() != 1
                        || !writable.contains(&identifier(set.col_names[0].0)?)
                    {
                        return Err(DENIED);
                    }
                    read.expr(&set.expr)?;
                }
                read.expr(&filter)?;
                for col in returning.unwrap_or_default() {
                    match col {
                        ResultColumn::Star => (),
                        ResultColumn::Expr(expr, _) => read.expr(expr)?,
                        _ => return Err(DENIED),
                    }
                }
            }
            _ => return Err(DENIED),
        }
        Ok(None)
    }

    // No statement is prepared against D1 until the whole batch passes.
    fn batch(&self, scope_id: Option<&str>, statements: &mut [Statement]) -> Checked<()> {
        if self.scope_column.is_some() != scope_id.is_some() {
            return Err("Gateway scope mismatch");
        }
        if scope_id.is_some_and(|id| !valid_id(id)) {
            return Err("Invalid scope ID");
        }
        for stmt in statements {
            if let Some(sql) = self.check(stmt).map_err(|_| DENIED)? {
                stmt.sql = sql;
                bind_scope(stmt, scope_id.ok_or(DENIED)?)?;
            }
        }
        Ok(())
    }
}

pub fn check_reads(config: &str, statements: &mut [Statement]) -> Checked<()> {
    let grants = Grants {
        read: serde_json::from_str(config).map_err(|_| INVALID_READ)?,
        scope_column: None,
        update: BTreeMap::new(),
    };
    if !grants.valid() {
        return Err(INVALID_READ);
    }
    grants.batch(None, statements)
}

pub fn check_role(
    config: &str,
    role: &str,
    scope_id: Option<&str>,
    statements: &mut [Statement],
) -> Checked<()> {
    let roles: BTreeMap<String, Grants> =
        serde_json::from_str(config).map_err(|_| INVALID_ROLES)?;
    if roles.is_empty()
        || roles.iter().any(|(name, grants)| {
            name.len() > 64
                || !name.starts_with(|c: char| c.is_ascii_lowercase())
                || !name.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_')
                })
                || !grants.valid()
        })
    {
        return Err(INVALID_ROLES);
    }
    roles.get(role).ok_or(DENIED)?.batch(scope_id, statements)
}

fn rewrite(
    tables: &Tables,
    read_only: &BTreeSet<String>,
    tenant: &str,
    stmt: &mut Statement,
) -> Checked<()> {
    let input = number(&stmt.sql, stmt.params.len())?;
    let arena = Bump::new();
    let command = parse(&arena, &input)?;
    let mut check = Read::default();
    if let Stmt::Insert { tbl_name, .. }
    | Stmt::Update { tbl_name, .. }
    | Stmt::Delete { tbl_name, .. } = &command
    {
        let name = table(tbl_name)?;
        if read_only.contains(&name) {
            return Err("Tenant table is read only");
        }
        check.write_fields = Some(columns(tables, &name)?);
    }
    let scope = format!("?{}", stmt.params.len() + 1);
    stmt.sql = match command {
        Stmt::Select(query) => {
            check.select(query)?;
            if check.ctes.iter().any(|c| tables.contains_key(c)) {
                return Err("Tenant table cannot be shadowed");
            }
            if check.tables.is_empty() {
                return Ok(());
            }
            check.scoped_sql(&input, query.with.is_some(), |name| {
                let fields = quote(columns(tables, name)?);
                Ok(format!(
                    "SELECT {fields} FROM main.\"{name}\" WHERE tenant_id = {scope}"
                ))
            })?
        }
        Stmt::Insert {
            with: None,
            or_conflict: None,
            tbl_name,
            columns,
            body: InsertBody::Select(values, upsert),
            returning,
        } => {
            let w = Write::new(tables, &tbl_name, &scope)?;
            let OneSelect::Values(rows) = &values.body.select else {
                return Err(UNSUPPORTED);
            };
            if values.with.is_some()
                || values.body.compounds.is_some()
                || values.limit.is_some()
                || values.order_by.is_some()
            {
                return Err(UNSUPPORTED);
            }
            let keys = match columns {
                Some(keys) => keys
                    .iter()
                    .map(|n| w.field(n.0))
                    .collect::<Checked<Vec<_>>>()?,
                None => w.fields.to_vec(),
            };
            let mut tuples = Vec::new();
            for row in rows {
                if row.len() != keys.len() {
                    return Err("Incorrect tenant row width");
                }
                check.exprs(row)?;
                let items = row
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(", ");
                tuples.push(format!("({scope}, {items})"));
            }
            let mut sql = format!(
                "INSERT INTO \"{}\" (tenant_id, {}) VALUES {}",
                w.name,
                quote(&keys),
                tuples.join(", ")
            );
            if let Some(clause) = upsert {
                sql.push_str(&w.upsert(clause, &mut check)?);
            }
            sql.push_str(&w.returning(returning, &mut check)?);
            sql
        }
        Stmt::Update {
            with: None,
            or_conflict: None,
            tbl_name,
            indexed: None,
            sets,
            from: None,
            where_clause,
            returning,
            order_by: None,
            limit: None,
        } => {
            let w = Write::new(tables, &tbl_name, &scope)?;
            format!(
                "UPDATE \"{}\" SET {}{}{}",
                w.name,
                w.sets(sets, &mut check)?,
                w.predicate(&where_clause, &mut check)?,
                w.returning(returning, &mut check)?
            )
        }
        Stmt::Delete {
            with: None,
            tbl_name,
            indexed: None,
            where_clause,
            returning,
            order_by: None,
            limit: None,
        } => {
            let w = Write::new(tables, &tbl_name, &scope)?;
            format!(
                "DELETE FROM \"{}\"{}{}",
                w.name,
                w.predicate(&where_clause, &mut check)?,
                w.returning(returning, &mut check)?
            )
        }
        _ => return Err(UNSUPPORTED),
    };
    bind_scope(stmt, tenant)
}

fn bind_scope(stmt: &mut Statement, id: &str) -> Checked<()> {
    if stmt.params.len() >= 100 {
        return Err("Scope requires one free D1 parameter");
    }
    if stmt.sql.len() > 100_000 {
        return Err("Scoped SQL exceeds the D1 statement limit");
    }
    stmt.params.push(id.into());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(sql: &str, n: usize) -> Checked<Statement> {
        let tables = BTreeMap::from([("documents".into(), vec!["id".into(), "title".into()])]);
        let mut stmt = Statement {
            sql: sql.into(),
            params: vec![0.into(); n],
        };
        rewrite(&tables, &BTreeSet::new(), "tenant_9", &mut stmt)?;
        Ok(stmt)
    }

    #[test]
    fn a_report_can_read_only_listed_tables() {
        let config = r#"["usage_totals","models"]"#;
        let statement = |sql: &str| Statement {
            sql: sql.into(),
            params: vec![],
        };
        let mut report = statement(
            "WITH totals AS (SELECT * FROM usage_totals)
            SELECT sum(t.amount) FROM totals t JOIN MODELS m USING(id)",
        );
        assert!(check_reads(config, std::slice::from_mut(&mut report)).is_ok());
        for bad in [
            "",
            "null",
            "[]",
            r#"["*"]"#,
            r#"["sqlite_schema"]"#,
            r#"["models","_cf_KV"]"#,
        ] {
            assert_eq!(
                check_reads(bad, std::slice::from_mut(&mut report)),
                Err(INVALID_READ)
            );
        }
        for sql in [
            "SELECT * FROM prompts",
            "SELECT * FROM usage_totals JOIN prompts USING(id)",
            "WITH data AS (SELECT * FROM prompts) SELECT * FROM data",
            "SELECT * FROM usage_totals WHERE EXISTS (SELECT 1 FROM prompts)",
            "SELECT 1 UNION ALL SELECT id FROM prompts",
            "SELECT * FROM usage_totals ORDER BY (SELECT id FROM prompts)",
            "SELECT * FROM main.usage_totals",
            "SELECT * FROM pragma_table_info('models')",
            "SELECT changes()",
            "WITH models AS (SELECT 1) SELECT * FROM models",
            "SELECT 1; SELECT 2",
            "UPDATE usage_totals SET amount = 2 RETURNING *",
            "INSERT INTO usage_totals VALUES(1)",
            "DELETE FROM models",
            "PRAGMA table_info(models)",
            "DROP TABLE models",
        ] {
            assert_eq!(
                check_reads(config, &mut [statement("SELECT 1"), statement(sql)]),
                Err(DENIED),
                "{sql}"
            );
        }
    }

    #[test]
    fn service_permissions_check_the_statement_and_all_its_expressions() {
        let config = r#"{
            "billing":{"read":["invoices","payments"],"update":{"invoices":["status","paid_at"]}},
            "corrections":{"read":["invoices"],"update":{"invoices":["amount"]}},
            "support":{"read":["invoices"]}
        }"#;
        let check = |role: &str, sql: &str| {
            check_role(
                config,
                role,
                None,
                &mut [Statement {
                    sql: sql.into(),
                    params: vec![],
                }],
            )
        };
        let update =
            "UPDATE invoices SET status='paid', paid_at=unixepoch() WHERE id=5 RETURNING *";
        assert_eq!(check("billing", update), Ok(()));
        assert_eq!(check("corrections", update), Err(DENIED));
        let correction = "UPDATE invoices SET amount=42 WHERE id=5";
        assert_eq!(check("corrections", correction), Ok(()));
        assert_eq!(check("billing", correction), Err(DENIED));
        assert_eq!(check("support", update), Err(DENIED));
        assert_eq!(check("support", "SELECT * FROM invoices"), Ok(()));
        assert_eq!(check("unknown", "SELECT 1"), Err(DENIED));
        let join = "SELECT * FROM invoices JOIN payments USING(id)";
        assert_eq!(check("billing", join), Ok(()));
        assert_eq!(check("support", join), Err(DENIED));
        for sql in [
            "UPDATE invoices SET status='paid'",
            "UPDATE invoices SET status='paid', amount=1 WHERE id=5",
            "UPDATE invoices SET (status,amount)=('paid',1) WHERE id=5",
            "UPDATE invoices SET status=(SELECT 'paid') WHERE id=5",
            "UPDATE invoices SET status='paid' WHERE id IN (SELECT id FROM payments)",
            "UPDATE invoices SET status='paid' WHERE id=5 RETURNING (SELECT 1)",
            "UPDATE invoices SET status='paid' FROM payments WHERE invoices.id=payments.id",
            "UPDATE OR REPLACE invoices SET status='paid' WHERE id=5",
            "WITH p AS (SELECT 1) UPDATE invoices SET status='paid' WHERE id=5",
            "UPDATE payments SET status='paid' WHERE id=5",
            "INSERT INTO invoices VALUES(1)",
            "DELETE FROM invoices WHERE id=5",
            "DROP TABLE invoices",
        ] {
            assert_eq!(check("billing", sql), Err(DENIED), "{sql}");
        }
        for invalid in [
            "{}",
            r#"{"*":{"read":["invoices"]}}"#,
            r#"{"x":{"read":["invoices"],"update":{"other":["amount"]}}}"#,
            r#"{"x":{"read":["invoices"],"update":{"invoices":["*"]}}}"#,
            r#"{"x":{"read":["invoices"],"delete":["invoices"]}}"#,
        ] {
            assert_eq!(check_role(invalid, "x", None, &mut []), Err(INVALID_ROLES));
        }
    }

    #[test]
    fn scope_ids_are_required_only_for_read_only_scoped_roles() {
        let config = r#"{
            "support":{"read":["invoices"],"scopeColumn":"account_id"},
            "billing":{"read":["invoices"]}
        }"#;
        let scope = Some("acme");
        for (role, id) in [("support", None), ("billing", scope)] {
            assert_eq!(
                check_role(config, role, id, &mut []),
                Err("Gateway scope mismatch")
            );
        }
        for id in ["", "a:b", "a b", &"x".repeat(129)] {
            assert_eq!(
                check_role(config, "support", Some(id), &mut []),
                Err("Invalid scope ID")
            );
        }
        for column in [
            "null",
            "42",
            r#""""#,
            r#""Account""#,
            r#""tenant_id""#,
            r#""a.b""#,
            r#""rowid""#,
        ] {
            let bad = config.replace("\"account_id\"", column);
            assert_eq!(
                check_role(&bad, "support", None, &mut []),
                Err(INVALID_ROLES)
            );
        }
        let bad = r#"{"x":{"read":["invoices"],"scopeColumn":"account_id","update":{"invoices":["status"]}}}"#;
        assert_eq!(check_role(bad, "x", scope, &mut []), Err(INVALID_ROLES));
    }

    #[test]
    fn scoped_reads_reuse_one_binding_for_all_sources() {
        let config = r#"{"support":{"read":["invoices","plans"],"scopeColumn":"customer_id"}}"#;
        let scoped = |sql: &str, n: usize| -> Checked<Statement> {
            let mut stmt = Statement {
                sql: sql.into(),
                params: vec![1.into(); n],
            };
            check_role(
                config,
                "support",
                Some("acme"),
                std::slice::from_mut(&mut stmt),
            )?;
            Ok(stmt)
        };
        let stmt = scoped(
            "/* report */ WITH recent AS (SELECT * FROM invoices WHERE id > ?2)
             SELECT * FROM recent LEFT JOIN plans p ON p.id=?1
             WHERE EXISTS (SELECT 1 FROM invoices WHERE id=?)",
            3,
        )
        .unwrap();
        assert_eq!(
            stmt.sql
                .matches("\"customer_id\" COLLATE BINARY = ?4")
                .count(),
            2
        );
        assert!(stmt.sql.contains("WHERE id=?3"));
        assert!(!stmt.sql.contains("acme"));
        assert_eq!(
            serde_json::json!(stmt.params),
            serde_json::json!([1, 1, 1, "acme"])
        );
        assert!(scoped("SELECT 1", 0).unwrap().params.is_empty());
        assert!(scoped("SELECT ?99 FROM invoices", 99).is_ok());
        assert_eq!(
            scoped("SELECT ?100 FROM invoices", 100).err(),
            Some("Scope requires one free D1 parameter")
        );
        let long = format!("SELECT * FROM invoices --{}", " ".repeat(99_970));
        assert_eq!(
            scoped(&long, 0).err(),
            Some("Scoped SQL exceeds the D1 statement limit")
        );
        for sql in [
            "WITH invoices AS (SELECT 1) SELECT * FROM invoices",
            "SELECT * FROM main.invoices",
            "SELECT * FROM invoices UNION SELECT * FROM payments",
            "SELECT * FROM invoices WHERE id IN (SELECT id FROM payments)",
            "UPDATE invoices SET status='paid' WHERE id=1",
            "DELETE FROM invoices",
        ] {
            assert_eq!(scoped(sql, 0).err(), Some(DENIED), "{sql}");
        }
    }

    #[test]
    fn scopes_once_without_reordering_values() {
        let result = query(
            "/* read */ SELECT '?', ?2, ?1, ? FROM documents a JOIN documents b USING(id) -- ?",
            3,
        )
        .unwrap();
        assert_eq!(result.sql.matches("main.\"documents\"").count(), 1);
        assert!(result.sql.contains("tenant_id = ?4"));
        assert!(result.sql.contains("SELECT '?', ?2, ?1, ?3"));
        assert_eq!(
            result.params,
            vec![serde_json::json!(0), 0.into(), 0.into(), "tenant_9".into()]
        );
        assert!(query("select 1", 0).unwrap().params.is_empty());
    }

    #[test]
    fn private_data_never_appears_in_sql() {
        for sql in [
            "SELECT * FROM documents",
            "UPDATE documents SET title = 'text' WHERE id = 7 OR id = 8 RETURNING *",
            "DELETE FROM documents",
            "INSERT INTO documents VALUES (1,'value'),(2,'second') ON CONFLICT(id) DO UPDATE SET title=excluded.title",
        ] {
            let stmt = query(sql, 0).unwrap();
            assert!(!stmt.sql.contains("tenant_9"));
            assert!(stmt.sql.contains("?1"));
            assert_eq!(stmt.params, vec![serde_json::json!("tenant_9")]);
        }
    }

    #[test]
    fn unsupported_statements_fail_before_execution() {
        for sql in [
            "SELECT * FROM main.documents",
            "SELECT * FROM other",
            "SELECT (SELECT id FROM other)",
            "SELECT 1 WHERE 1 IN documents",
            "SELECT tenant_id FROM documents",
            "SELECT rowid FROM documents",
            "DELETE FROM documents; SELECT 1",
            "UPDATE documents SET tenant_id = 'x'",
            "WITH documents AS (SELECT 1) SELECT * FROM documents",
            "SELECT * FROM pragma_table_info('documents')",
            "INSERT INTO documents SELECT * FROM documents",
            "SELECT 1\0",
            "UPDATE documents SET title = (SELECT title FROM documents)",
            "EXPLAIN SELECT 1",
            "SELECT 1 FROM documents ORDER BY (SELECT 1 FROM other)",
            "SELECT ?1 FROM documents",
            "SELECT :x FROM documents",
        ] {
            assert!(query(sql, 0).is_err(), "unexpectedly accepted {sql}");
        }
    }
}
