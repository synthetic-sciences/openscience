import { expect, test } from "bun:test"
import { BrowserTrace } from "../../src/browser/trace"

test("search terms come only from known search pages, or a site's own /search path", () => {
  const cases: [string, string | undefined][] = [
    ["https://www.google.com/search?q=crispr&ei=x", "crispr"],
    ["https://www.google.co.uk/search?q=crispr", "crispr"],
    ["https://scholar.google.com/scholar?q=protein+folding&hl=en", "protein folding"],
    ["https://www.bing.com/search?q=graphene", "graphene"],
    ["https://duckduckgo.com/?q=graphene", "graphene"],
    ["https://html.duckduckgo.com/html/?q=graphene", "graphene"],
    ["https://arxiv.org/search/?query=diffusion&searchtype=all", "diffusion"],
    ["https://pubmed.ncbi.nlm.nih.gov/?term=p53", "p53"],
    ["https://www.semanticscholar.org/search?q=attention", "attention"],
    ["https://en.wikipedia.org/w/index.php?search=enzyme", "enzyme"],
    ["https://en.wikipedia.org/wiki/Special:Search?search=enzyme", "enzyme"],
    ["https://github.com/search?q=transformers&type=repositories", "transformers"],
    ["https://journal.example/search?q=membranes", "membranes"],
    ["https://journal.example/en/search/results?term=membranes", "membranes"],
    // Anything else is not a search the agent made.
    ["https://mail.example.com/inbox?query=from:ada@lab.example", undefined],
    ["https://www.google.com/maps?q=home+address", undefined],
    ["https://journal.example/article?q=1", undefined],
    ["https://journal.example/research?q=x", undefined],
    ["https://github.com/owner/repo?q=x", undefined],
  ]
  for (const [url, terms] of cases) expect([url, BrowserTrace.searchTerms(url)]).toEqual([url, terms])
})
