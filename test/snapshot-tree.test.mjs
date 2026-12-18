import test from "node:test";
import assert from "node:assert/strict";
import { renderAxTree } from "../src/bridge/snapshot/tree.mjs";

const button = (name, backendNodeId, extra = {}) => ({
  role: "button",
  name,
  backendNodeId,
  children: [],
  ...extra,
});

test("renders headings, buttons with refs, and text lines", () => {
  const nodes = [
    {
      role: "root",
      name: "",
      children: [
        { role: "heading", name: "Host", children: [] },
        button("Continue", 17),
      ],
    },
  ];
  const { content, refs } = renderAxTree(nodes, {});
  assert.equal(content, 'root\n  heading "Host"\n  button "Continue" [ref=1]');
  assert.deepEqual(refs, [
    { refId: 1, backendNodeId: 17, role: "button", name: "Continue" },
  ]);
});

test("interactiveOnly drops non-interactive nodes and keeps buttons", () => {
  const nodes = [
    {
      role: "root",
      name: "",
      children: [
        { role: "heading", name: "Host", children: [] },
        button("Continue", 17),
      ],
    },
  ];
  const { content } = renderAxTree(nodes, { interactiveOnly: true });
  assert.ok(!content.includes("heading"));
  assert.ok(content.includes('button "Continue"'));
});

test("maxResultLength truncates the content", () => {
  const nodes = [
    {
      role: "root",
      name: "",
      children: [{ role: "heading", name: "A long enough heading", children: [] }],
    },
  ];
  const { content } = renderAxTree(nodes, { maxResultLength: 12 });
  assert.ok(content.length <= 12, `content too long: ${content.length}`);
});

test("empty text nodes are omitted and refIds are sequential from startRefId", () => {
  const nodes = [
    {
      role: "root",
      name: "",
      children: [
        { role: "text", name: "   ", children: [] },
        { role: "text", name: "", children: [] },
        { role: "text", name: "Hello", children: [] },
        button("A", 5),
        button("B", 6),
      ],
    },
  ];
  const { content, refs } = renderAxTree(nodes, { startRefId: 3 });
  assert.equal(refs.map((r) => r.refId).join(","), "3,4");
  assert.equal(content.split("\n").length, 4); // root, text, button A, button B
  assert.ok(content.includes('text "Hello"'));
});

test("text names are JSON-escaped", () => {
  const nodes = [
    {
      role: "root",
      name: "",
      children: [{ role: "text", name: 'He said "hi"\nbye', children: [] }],
    },
  ];
  const { content } = renderAxTree(nodes, {});
  assert.ok(content.includes('text "He said \\"hi\\"\\nbye"'), content);
});

test("unnamed containers collapse: empty dropped, single child inlined, multi kept", () => {
  const nodes = [
    {
      role: "root",
      name: "",
      children: [
        { role: "container", name: "", children: [] },
        { role: "container", name: "", children: [button("X", 1)] },
        {
          role: "container",
          name: "",
          children: [
            { role: "text", name: "a", children: [] },
            { role: "text", name: "b", children: [] },
          ],
        },
      ],
    },
  ];
  const { content } = renderAxTree(nodes, {});
  assert.equal(
    content,
    'root\n  button "X" [ref=1]\n  container\n    text "a"\n    text "b"',
  );
});

test("ignored nodes are replaced by their children", () => {
  const nodes = [
    {
      role: "root",
      name: "",
      children: [
        {
          role: "container",
          name: "",
          ignored: true,
          children: [button("Deep", 9)],
        },
      ],
    },
  ];
  const { content } = renderAxTree(nodes, {});
  assert.equal(content, 'root\n  button "Deep" [ref=1]');
});
