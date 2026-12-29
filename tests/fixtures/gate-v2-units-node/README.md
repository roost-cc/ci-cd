A repo whose unit stage has one unit for each `node --test` file, with the
inputs of each unit from Node's V8 coverage. `lib/a.js` is an input of
`tests/a.test.js` only; `lib/b.js`, and `lib/child.js`, which a child process
loads, are inputs of `tests/b.test.js` only.
