import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import ts from "typescript";

const APP_PATH = path.resolve("ui/src/App.tsx");
const BUDGET = Object.freeze({ lines: 1900, useState: 30, useRef: 24 });

function isNamedCall(node, name) {
  return ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === name;
}

function findApp(sourceFile) {
  let app;
  sourceFile.forEachChild((node) => {
    if (
      ts.isFunctionDeclaration(node)
      && node.name?.text === "App"
      && node.body
    ) app = node;
  });
  if (!app) throw new Error("App function was not found in ui/src/App.tsx.");
  return app;
}

function countDescendants(node, predicate) {
  let count = 0;
  const visit = (current) => {
    if (predicate(current)) count += 1;
    current.forEachChild(visit);
  };
  node.forEachChild(visit);
  return count;
}

export function analyzeApp(sourceText) {
  const sourceFile = ts.createSourceFile(APP_PATH, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const app = findApp(sourceFile);
  let useState = 0;
  let useRef = 0;
  for (const statement of app.body.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.initializer && isNamedCall(declaration.initializer, "useState")) useState += 1;
      if (declaration.initializer && isNamedCall(declaration.initializer, "useRef")) useRef += 1;
    }
  }
  const directAbortControllers = countDescendants(
    app.body,
    (node) => ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "AbortController",
  );
  const directTimers = countDescendants(
    app.body,
    (node) => ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ["setTimeout", "setInterval", "clearTimeout", "clearInterval"].includes(node.expression.name.text),
  );
  const directJobPollTimers = countDescendants(
    app.body,
    (node) => ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ["setTimeout", "setInterval"].includes(node.expression.name.text),
  );
  return {
    lines: sourceText.split(/\r?\n/u).length - 1,
    useState,
    useRef,
    directAbortControllers,
    directTimers,
    directJobPollTimers,
  };
}

const sourceText = await readFile(APP_PATH, "utf8");
const result = analyzeApp(sourceText);
const accepted = result.lines <= BUDGET.lines
  && result.useState <= BUDGET.useState
  && result.useRef <= BUDGET.useRef
  && result.directAbortControllers === 0
  && result.directTimers === 0
  && result.directJobPollTimers === 0;
process.stdout.write(`${JSON.stringify({ budget: BUDGET, result }, null, 2)}\n`);
if (!accepted) process.exitCode = 1;
