import type { WeaveNode } from '../../src/index.ts';

/**
 * Nodes that reach each other to ask (WeaveNode.askNode), as they would over a connection: for tests that hand events
 * over by hand. The question arrives with the asker's own key, which a connection proves.
 */
export function reach(nodes: WeaveNode[]): void {
  for (const node of nodes)
    node.askNode = (person, q) => {
      const there = nodes.find((n) => n.identity.author === person);
      return there ? there.answerNode(q, { key: node.identity.did }) : Promise.reject(new Error("the company's node can't be reached now: it hands out the keys"));
    };
}
