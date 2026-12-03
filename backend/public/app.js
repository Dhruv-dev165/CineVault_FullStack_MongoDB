const API_BASE = window.CINEVAULT_API_URL || "";
const grid = document.getElementById("movieGrid");
const status = document.getElementById("searchStatus");
const title = document.getElementById("resultsTitle");
const searchInput = document.getElementById("searchInput");
let movies = [];
let activeCategory = "All";
let activeView = "latest";
let searchTerm = "";
let selectedGenre = "All";
let selectedYear = "All";
const WATCHLIST_KEY = "cinevault-watchlist-v1";
let watchlist = readWatchlist();

function readWatchlist() {
  try { return new Set(JSON.parse(localStorage.getItem(WATCHLIST_KEY) || "[]")); }
  catch { return new Set(); }
}
function saveWatchlist() {
  try { localStorage.setItem(WATCHLIST_KEY, JSON.stringify([...watchlist])); }
  catch { status.textContent = "Watchlist could not be saved on this device."; }
}
const safe = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function safeHttpUrl(value) {
  try { const u = new URL(String(value || ""), location.href); return ["http:","https:"].includes(u.protocol) ? u.href : ""; }
  catch { return ""; }
}
function rating(movie) {
  const n = Number.parseFloat(movie.imdbRating);
  return Number.isFinite(n) ? n : 0;
}
function movieId(movie) { return String(movie.id || movie.imdbID || movie.title || movie.name || ""); }
function movieTitle(movie) { return movie.title || movie.name || "Untitled"; }
function posterMarkup(movie) {
  const poster = safeHttpUrl(movie.poster || movie.posterUrl || movie.image);
  const r = rating(movie);
  return (poster ? '<img class="movie-poster-image" src="'+safe(poster)+'" alt="'+safe(movieTitle(movie))+'" loading="lazy">' : '<div class="movie-poster-fallback">🎬</div>') +
    (r ? '<span class="imdb-rating-badge"><span class="imdb-star">★</span> IMDb '+r.toFixed(1)+'</span>' : "");
}
function filteredMovies() {
  let list = movies.filter(movie => {
    const category = String(movie.category || movie.type || "").toLowerCase();
    const type = String(movie.type || "").toLowerCase();
    const text = [movie.title,movie.name,movie.category,movie.language,movie.synopsis,movie.year,...(movie.genres||[])].join(" ").toLowerCase();
    const categoryOk = activeCategory === "All" ||
      category.includes(activeCategory.toLowerCase()) || type.includes(activeCategory.toLowerCase()) ||
      (activeCategory === "Web Series" && /series/.test(type+" "+category)) ||
      (activeCategory === "Hollywood Web Series" && /hollywood/.test(category+" "+type) && /series/.test(category+" "+type));
    const genreOk = selectedGenre === "All" || (movie.genres||[]).some(g => String(g).toLowerCase() === selectedGenre.toLowerCase());
    const yearOk = selectedYear === "All" || String(movie.year) === selectedYear;
    return categoryOk && genreOk && yearOk && text.includes(searchTerm) &&
      (activeView !== "watchlist" || watchlist.has(movieId(movie)));
  });
  if (activeView === "top") list.sort((a,b) => rating(b)-rating(a));
  else if (activeView === "trending") list.sort((a,b) => new Date(b.updatedAt||b.createdAt||0)-new Date(a.updatedAt||a.createdAt||0));
  else list.sort((a,b) => new Date(b.createdAt||0)-new Date(a.createdAt||0));
  return list;
}
function render() {
  const list = filteredMovies();
  const names = {latest:"Latest titles",trending:"Trending now",top:"Top rated",watchlist:"My watchlist"};
  title.textContent = names[activeView] || "Browse titles";
  if (!list.length) {
    grid.innerHTML = '<div class="empty-state">'+(activeView==="watchlist"?"Your watchlist is empty. Tap the bookmark on any title to save it.":"No matching titles found. Try changing your filters.")+'</div>';
    return;
  }
  grid.innerHTML = list.map(movie => {
    const id = movieId(movie), saved = watchlist.has(id);
    return '<article class="movie-card" data-movie-id="'+safe(id)+'" tabindex="0" role="button" aria-label="Open details for '+safe(movieTitle(movie))+'">'+
      '<div class="movie-poster">'+posterMarkup(movie)+'</div>'+
      '<div class="movie-info"><h3>'+safe(movieTitle(movie))+'</h3><p>'+safe(movie.category||movie.type||"Movie")+' · '+safe(movie.year||"")+' · '+safe(movie.language||"")+'</p>'+
      '<button class="watchlist-toggle '+(saved?"saved":"")+'" type="button" data-save-id="'+safe(id)+'" aria-label="'+(saved?"Remove from":"Add to")+' watchlist">'+(saved?"♥ Saved":"＋ Watchlist")+'</button></div></article>';
  }).join("");
  grid.querySelectorAll(".movie-poster-image").forEach(img=>img.addEventListener("error",()=>{img.replaceWith(Object.assign(document.createElement("div"),{className:"movie-poster-fallback",textContent:"🎬"}));},{once:true}));
}
function renderFilters() {
  const genres = [...new Set(movies.flatMap(m=>Array.isArray(m.genres)?m.genres:[]).filter(Boolean))].sort();
  const years = [...new Set(movies.map(m=>String(m.year||"")).filter(y=>/^\d{4}$/.test(y)))].sort().reverse();
  const genreSelect=document.getElementById("genreFilter"), yearSelect=document.getElementById("yearFilter");
  genreSelect.innerHTML='<option value="All">All genres</option>'+genres.map(g=>'<option value="'+safe(g)+'">'+safe(g)+'</option>').join("");
  yearSelect.innerHTML='<option value="All">All years</option>'+years.map(y=>'<option value="'+safe(y)+'">'+safe(y)+'</option>').join("");
}
function openMovie(movie) {
  document.getElementById("movieDetailsDialog")?.remove();
  const dialog=document.createElement("dialog"); dialog.id="movieDetailsDialog";
  dialog.className="movie-dialog";
  const poster=safeHttpUrl(movie.poster||movie.posterUrl||movie.image);
  const trailerUrl="https://www.youtube.com/results?search_query="+encodeURIComponent(movieTitle(movie)+" "+(movie.year||"")+" official trailer");
  const qualities=["480p","720p","1080p"].map(q=>{const u=safeHttpUrl(movie.links?.[q]);return u?'<a class="movie-link-button" href="'+safe(u)+'" target="_blank" rel="noopener noreferrer">Open authorized '+q+' link</a>':""}).join("");
  const r=rating(movie);
  dialog.innerHTML='<button class="dialog-close" id="closeMovieDialog" aria-label="Close">✕</button>'+
    (poster?'<img class="dialog-poster" src="'+safe(poster)+'" alt="'+safe(movieTitle(movie))+'">':"")+
    '<h2>'+safe(movieTitle(movie))+'</h2><p class="dialog-meta">'+safe(movie.category||movie.type||"Movie")+' · '+safe(movie.year||"")+' · '+safe(movie.language||"")+(r?" · ★ IMDb "+r.toFixed(1):"")+'</p>'+
    '<p class="dialog-description">'+safe(movie.synopsis||"No synopsis available.")+'</p>'+
    (movie.genres?.length?'<p><b>Genres:</b> '+safe(movie.genres.join(", "))+'</p>':"")+
    (movie.director?'<p><b>Director:</b> '+safe(movie.director)+'</p>':"")+
    (movie.cast?.length?'<p><b>Cast:</b> '+safe(movie.cast.join(", "))+'</p>':"")+
    (movie.runtime?'<p><b>Runtime:</b> '+safe(movie.runtime)+' min</p>':"")+
    '<div class="dialog-actions"><a class="movie-link-button secondary" href="'+safe(trailerUrl)+'" target="_blank" rel="noopener noreferrer">Find official trailer ↗</a>'+
    '<button class="movie-link-button save-dialog" id="dialogSave">'+(watchlist.has(movieId(movie))?"♥ Remove from watchlist":"＋ Add to watchlist")+'</button></div>'+
    (qualities?'<div class="dialog-actions">'+qualities+'</div>':'<p class="no-links">No authorized viewing links have been added for this title.</p>');
  document.body.appendChild(dialog); dialog.showModal();
  document.getElementById("closeMovieDialog").onclick=()=>dialog.close();
  document.getElementById("dialogSave").onclick=()=>{toggleWatchlist(movieId(movie));document.getElementById("dialogSave").textContent=watchlist.has(movieId(movie))?"♥ Remove from watchlist":"＋ Add to watchlist";render();};
  dialog.addEventListener("click",e=>{if(e.target===dialog)dialog.close();});
  dialog.addEventListener("close",()=>dialog.remove(),{once:true});
}
function toggleWatchlist(id) {
  if(watchlist.has(id)) watchlist.delete(id); else watchlist.add(id);
  saveWatchlist();
  status.textContent=watchlist.size+" saved title(s) in your watchlist";
}
grid.addEventListener("click",event=>{
  const save=event.target.closest("[data-save-id]");
  if(save){event.stopPropagation();toggleWatchlist(save.dataset.saveId);render();return;}
  const card=event.target.closest("[data-movie-id]");
  if(card){const movie=movies.find(m=>movieId(m)===card.dataset.movieId);if(movie)openMovie(movie);}
});
grid.addEventListener("keydown",event=>{if(event.key!=="Enter"&&event.key!==" ")return;const card=event.target.closest("[data-movie-id]");if(card){event.preventDefault();const movie=movies.find(m=>movieId(m)===card.dataset.movieId);if(movie)openMovie(movie);}});
document.getElementById("searchForm").addEventListener("submit",e=>{e.preventDefault();searchTerm=searchInput.value.trim().toLowerCase();render();});
searchInput.addEventListener("input",()=>{searchTerm=searchInput.value.trim().toLowerCase();render();});
document.getElementById("genreFilter").addEventListener("change",e=>{selectedGenre=e.target.value;render();});
document.getElementById("yearFilter").addEventListener("change",e=>{selectedYear=e.target.value;render();});
document.querySelectorAll("[data-view]").forEach(button=>button.addEventListener("click",()=>{activeView=button.dataset.view;document.querySelectorAll("[data-view]").forEach(b=>b.classList.toggle("active",b===button));render();}));
document.querySelectorAll("[data-category]").forEach(button=>button.addEventListener("click",()=>{activeCategory=button.dataset.category;document.querySelectorAll("[data-category]").forEach(b=>b.classList.toggle("active",b===button));render();}));
document.getElementById("clearFilters").addEventListener("click",()=>{activeCategory="All";selectedGenre="All";selectedYear="All";searchTerm="";activeView="latest";searchInput.value="";document.getElementById("genreFilter").value="All";document.getElementById("yearFilter").value="All";document.querySelectorAll("[data-view]").forEach(b=>b.classList.toggle("active",b.dataset.view==="latest"));document.querySelectorAll("[data-category]").forEach(b=>b.classList.toggle("active",b.dataset.category==="All"));render();});
const menu=document.getElementById("menuToggle");menu.addEventListener("click",()=>{const nav=document.getElementById("mainNav");const open=nav.classList.toggle("open");menu.setAttribute("aria-expanded",String(open));});
async function loadMovies(){
 try{
  const response=await fetch(API_BASE+"/api/movies",{headers:{Accept:"application/json"}});
  if(!response.ok)throw new Error("HTTP "+response.status);
  const data=await response.json();movies=Array.isArray(data)?data:(Array.isArray(data.movies)?data.movies:[]);
  status.textContent=movies.length?movies.length+" titles loaded · IMDb ratings appear when OMDb matches":"Catalogue connected · no titles saved yet";
  renderFilters();render();
 }catch(error){status.textContent="Could not connect to CineVault catalogue";grid.innerHTML='<div class="empty-state">Catalogue unavailable. Please refresh shortly.</div>';console.error(error);}
}
loadMovies();
