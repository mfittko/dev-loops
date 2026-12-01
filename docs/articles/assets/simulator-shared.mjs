// Full-window toggle and graph sizing shared by simulator.html and simulator-overview.html.
// The crumbs and bhead moves apply only where the page has them (simulator.html).
(function(){
  const board = document.querySelector(".board"), btn = document.getElementById("fulltoggle"), fs = document.getElementById("fstep");
  const now = document.getElementById("now"), no = document.getElementById("stepno");
  const sync = () => { fs.innerHTML = ""; const s = document.createElement("small"); s.textContent = no ? no.textContent : ""; fs.append(s, now ? now.textContent : ""); };
  function set(on){
    board.classList.toggle("full", on); document.body.classList.toggle("board-full", on); const cr = document.getElementById("crumbs"), bh = document.querySelector(".bhead"), nav = document.querySelector(".fullbar .fnav"); if (cr && bh){ if (on) nav.before(cr); else bh.prepend(cr); } const gd = document.getElementById("gdesc"); fs.title = gd ? gd.textContent : "";
    btn.textContent = on ? "Exit" : "Full window"; btn.title = on ? "Exit full window (Esc or F)" : "Show the graph in the full window (F)"; btn.setAttribute("aria-pressed", String(on));
    if (on){ sync(); btn.focus(); }
  }
  btn.addEventListener("click", () => set(!board.classList.contains("full")));
  document.getElementById("fnext").addEventListener("click", () => document.getElementById("next").click());
  document.getElementById("fback").addEventListener("click", () => document.getElementById("back").click());
  new MutationObserver(sync).observe(now, {childList:true, characterData:true, subtree:true});
  // Esc leaves the full window before any other Esc handling; F toggles it.
  document.addEventListener("keydown", e => {
    if (e.target.matches && e.target.matches("input,select,textarea")) return;
    if (e.key === "Escape" && board.classList.contains("full")){ e.preventDefault(); e.stopImmediatePropagation(); set(false); }
    else if ((e.key === "f" || e.key === "F") && !e.metaKey && !e.ctrlKey && !e.altKey){ e.preventDefault(); set(!board.classList.contains("full")); }
  }, true);
  const sync2 = () => { const n = document.getElementById("next"), b = document.getElementById("back"); document.getElementById("fnext").disabled = n.disabled; document.getElementById("fback").disabled = b.disabled; };
  new MutationObserver(sync2).observe(document.getElementById("next"), {attributes:true}); new MutationObserver(sync2).observe(document.getElementById("back"), {attributes:true}); sync2();
})();
(function(){
  // ponytail: one clamp for every graph; tune MIN/MAX if node text reads too small or too big
  const MIN = 0.75, MAX = 1;
  const svg = document.querySelector(".board svg"), box = svg.parentElement, board = document.querySelector(".board");
  function size(){
    const vb = svg.viewBox.baseVal; if (!vb || !vb.width) return;
    const full = board.classList.contains("full");
    const aw = box.clientWidth - 2, ah = full ? board.clientHeight - (svg.getBoundingClientRect().top - board.getBoundingClientRect().top) - 16 : Math.max(320, innerHeight * 0.84);
    const k = Math.min(full ? 1.2 : MAX, Math.max(MIN, Math.min(aw / vb.width, ah / vb.height)));
    svg.style.width = Math.round(vb.width * k) + "px"; svg.style.height = Math.round(vb.height * k) + "px";
    svg.style.marginInline = vb.width * k < aw ? "auto" : "0";
  }
  new MutationObserver(size).observe(svg, {attributes:true, attributeFilter:["viewBox"]});
  new MutationObserver(size).observe(board, {attributes:true, attributeFilter:["class"]});
  addEventListener("resize", size); size();
})();
