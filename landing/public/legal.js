// Contact email and legal-entity details are stored split or reversed and
// assembled here, so crawlers reading the raw HTML don't harvest them.
document.querySelectorAll('.eml[data-e]').forEach(function (el) {
  var e = el.getAttribute('data-e').split('').reverse().join('');
  var a = document.createElement('a'); a.href = 'mailto:' + e; a.textContent = e; el.replaceWith(a);
});
document.querySelectorAll('.le[data-a]').forEach(function (el) {
  el.textContent = el.getAttribute('data-a') + (el.getAttribute('data-b') || '');
});
