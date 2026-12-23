/**
 * AST check for content-planning sources. A database handle may only be the first argument of
 * queryWithMetaTenant or withMetaTenantTransaction, and that call must pass alwaysTenant: true.
 * Copying the handle, destructuring it, calling .query on it, or handing it to any other function is a violation.
 */
import ts from 'typescript';

const HELPERS = new Set(['queryWithMetaTenant', 'withMetaTenantTransaction']);

export function dbHandleViolations(fileName: string, source: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const aliases = new Set<string>();
  const violations: string[] = [];
  const tenantConst = /const TENANT_GUC = \{ alwaysTenant: true \} as const;/.test(source);

  const isHandleExpr = (node: ts.Node): boolean => {
    if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return node.name.text === 'db' || node.name.text === 'pool';
    }
    if (ts.isIdentifier(node) && aliases.has(node.text)) return true;
    if (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node)) return isHandleExpr(node.expression);
    return false;
  };

  const allowedLifecycle = (node: ts.Node): boolean => {
    const parent = node.parent;
    if (!parent) return false;
    // private get db() { return this.pool; }
    if (ts.isReturnStatement(parent)) return true;
    // if (!this.pool) this.pool = new Pool(...)
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === node) return true;
    if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isParenthesizedExpression(parent)) return allowedLifecycle(parent);
    // this.pool?.end() and this.pool.end()
    if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'end') return true;
    return false;
  };

  const alwaysTenant = (call: ts.CallExpression): boolean => {
    const last = call.arguments[call.arguments.length - 1];
    if (!last) return false;
    if (ts.isIdentifier(last) && last.text === 'TENANT_GUC' && tenantConst) return true;
    if (!ts.isObjectLiteralExpression(last)) return false;
    return last.properties.some((prop) => ts.isPropertyAssignment(prop)
      && ts.isIdentifier(prop.name) && prop.name.text === 'alwaysTenant'
      && prop.initializer.kind === ts.SyntaxKind.TrueKeyword);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && isHandleExpr(node.initializer)) {
      if (ts.isIdentifier(node.name)) aliases.add(node.name.text);
      violations.push(`${fileName}: database handle assigned to another variable`);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'query'
      && isHandleExpr(node.expression.expression)) {
      violations.push(`${fileName}: direct query on a database handle`);
    }
    if (isHandleExpr(node) && !allowedLifecycle(node)) {
      const parent = node.parent;
      const call = parent && ts.isCallExpression(parent) ? parent : null;
      const first = call?.arguments[0] === node;
      const helper = call && ts.isIdentifier(call.expression) && HELPERS.has(call.expression.text);
      if (!(call && first && helper && alwaysTenant(call))) {
        // The getter's `this.db` / `this.pool` reads that are not lifecycle and not a helper argument.
        if (!(parent && ts.isPropertyAccessExpression(parent) && parent.expression === node)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          violations.push(`${fileName}:${line}: database handle used outside the tenant helpers`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}
