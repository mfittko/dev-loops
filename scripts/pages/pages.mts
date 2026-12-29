// The one table of the site's pages. build-site.mts publishes from it and builds the nav,
// render-article.mts renders each row with `md`. Rename or add a page here.

export interface Page {
  /** `source` rows are rendered and not published. */
  kind: "landing" | "article" | "deck" | "source";
  /** Below docs/presentations/ for a deck, below docs/articles/ otherwise. */
  file: string;
  /** Published name when it differs from `file`. */
  outFile?: string;
  /** Markdown twin that `file` is rendered from. */
  md?: string;
  /** Nav text. The nav lists articles first, then decks, then `lastNavLabel` rows. */
  navLabel?: string;
  lastNavLabel?: string;
  /** Simulator pages get their own nav styling. */
  simulator?: boolean;
  title?: string;
  subtitle?: string;
  description?: string;
}

export const PAGES: readonly Page[] = [
  // The landing page: the intro article, published as index.html.
  { kind: "landing", file: "introducing-dev-loops.html", md: "introducing-dev-loops.md" },
  { kind: "article", file: "dev-loops-deep-dive.html", md: "dev-loops-deep-dive.md", navLabel: "Deep dive" },
  // The lifecycle overview is the Simulator entrypoint; the detailed route stays directly available.
  { kind: "article", file: "simulator.html", simulator: true },
  { kind: "article", file: "simulator-overview.html", simulator: true, lastNavLabel: "Simulator" },
  // The deep-dive article and deck share a source basename under different docs/ dirs, so the
  // deck publishes under a distinct name to avoid clobbering the article in site/.
  {
    kind: "deck",
    file: "introducing-dev-loops.html",
    title: "Introducing dev-loops",
    subtitle: "A coordination runtime for AI-assisted development",
    description: "The concept, the data behind it, and how to run the loop on your own project.",
    navLabel: "Intro (deck)",
  },
  {
    kind: "deck",
    file: "dev-loops-deep-dive.html",
    outFile: "dev-loops-deep-dive-deck.html",
    title: "dev-loops: A Deep Dive",
    subtitle: "Coordination delay and the waiting between actions",
    description: "How explicit handoffs on a state graph and measuring the wait between actions cut delivery delay.",
    navLabel: "Deep dive (deck)",
  },
  {
    kind: "deck",
    file: "state-graph-surface.html",
    title: "The State Graph Is the Surface",
    subtitle: "Authoritative state, bounded loops, and human authority",
    description: "How dev-loops turns lifecycle state and evidence into one governed control surface.",
    navLabel: "State graph (deck)",
  },
  {
    kind: "deck",
    file: "finding-the-flow.html",
    title: "Finding the flow",
    subtitle: "Loops, graphs, and more reliable AI agents",
    description: "Enforced workflows, recovery, human decisions and cost tradeoffs, with dev-loops as a worked example.",
    navLabel: "Finding the flow (deck)",
  },
  { kind: "source", file: "how-dev-loops-decided-itself.html", md: "how-dev-loops-decided-itself.md" },
];

/** A published file name: the distinct outFile when set, else file. */
export const publishedName = (page: Page) => page.outFile ?? page.file;

/** The parts of the site that build-site.mts reads from a page table. */
export function sitePages(pages: readonly Page[] = PAGES) {
  const ofKind = (kind: Page["kind"]) => pages.filter((page) => page.kind === kind);
  const [landing] = ofKind("landing");
  if (!landing) throw new Error("the page table has no landing page");
  const articles = ofKind("article");
  const decks = ofKind("deck");
  const navLinks = [
    ...[...articles, ...decks].flatMap((page) => (page.navLabel ? [{ file: publishedName(page), label: page.navLabel }] : [])),
    ...pages.flatMap((page) => (page.lastNavLabel ? [{ file: publishedName(page), label: page.lastNavLabel }] : [])),
  ];
  const simulators = new Set(pages.filter((page) => page.simulator).map(publishedName));
  return { landing, articles, decks, navLinks, simulators };
}

export type SitePages = ReturnType<typeof sitePages>;

export const SITE = sitePages();
export const { landing: LANDING, articles: ARTICLES, decks: DECKS, navLinks: NAV_LINKS } = SITE;

/** Rendered articles: markdown source and derived HTML twin. */
export const RENDERED_ARTICLES = PAGES.flatMap((page) => (page.md ? [{ md: page.md, html: page.file }] : []));
