import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

const appPath = 'server/app.ts';
const databasePath = 'server/database.ts';
const documentPath = 'docs/SYSTEM_DESIGN.md';
const methods = new Set(['all', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put']);
const sourceFile = (path) => new URL(`../${path}`, import.meta.url);
const read = (path) => readFileSync(sourceFile(path), 'utf8');

function inventoryItem(label, path, line) {
  return `- \`${label}\` · [${path}](../${path}#L${line})`;
}

function readRoutes() {
  const source = ts.createSourceFile(appPath, read(appPath), ts.ScriptTarget.Latest, true);
  const routes = [];

  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: receiver, name } = node.expression;
      if (ts.isIdentifier(receiver) && receiver.text === 'app' && (methods.has(name.text) || name.text === 'route')) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const [path] = node.arguments;
        if (name.text === 'route' || !path || !ts.isStringLiteralLike(path)) {
          throw new Error(`Unsupported route declaration at ${appPath}:${line}`);
        }
        routes.push(inventoryItem(`${name.text.toUpperCase()} ${path.text}`, appPath, line));
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return routes;
}

function readTables() {
  const source = ts.createSourceFile(databasePath, read(databasePath), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || name.text !== 'schema') continue;
      if (!initializer || !ts.isNoSubstitutionTemplateLiteral(initializer)) {
        throw new Error(`Expected a static schema in ${databasePath}`);
      }
      const start = initializer.getStart(source) + 1;
      const sql = source.text.slice(start, initializer.end - 1);
      return [...sql.matchAll(/^[ \t]*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_]\w*)\s*\(/gim)]
        .map(({ 1: name, index }) => inventoryItem(name, databasePath, source.getLineAndCharacterOfPosition(start + index).line + 1));
    }
  }
  throw new Error(`Missing schema in ${databasePath}`);
}

const document = read(documentPath);
const starts = [...document.matchAll(/^<!-- system-design:inventory:start -->(?=\r?\n|$)/gm)];
const ends = [...document.matchAll(/^<!-- system-design:inventory:end -->(?=\r?\n|$)/gm)];
if (starts.length !== 1 || ends.length !== 1 || starts[0].index >= ends[0].index) {
  throw new Error(`Expected one inventory marker pair in ${documentPath}`);
}

const start = starts[0].index + starts[0][0].length;
const newline = document.startsWith('\r\n', start) ? '\r\n' : '\n';
const rows = ['', '', '### HTTP API', '', ...readRoutes(), '', '### SQLite 表', '', ...readTables(), '', ''];
const updated = document.slice(0, start) + rows.join(newline) + document.slice(ends[0].index);
if (document !== updated) {
  if (process.argv.includes('--check')) {
    console.error(`${documentPath} inventory is out of date. Run npm run docs:generate.`);
    process.exitCode = 1;
  } else {
    writeFileSync(sourceFile(documentPath), updated, 'utf8');
  }
}
