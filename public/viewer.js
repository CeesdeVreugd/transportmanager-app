// Gemeenschappelijk voor alle viewers (PDF, Excel, Word, e-mail, afbeelding).
(function () {
  // Terug: kwam je van een pagina van de app, dan history.back(); anders naar
  // het terug-adres uit de link.
  document.querySelectorAll('[data-viewer-terug]').forEach(function (a) {
    a.addEventListener('click', function (ev) {
      try {
        if (document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1) {
          ev.preventDefault();
          history.back();
        }
      } catch (e) {
        /* gewoon de link volgen */
      }
    });
  });

  // Excel-tabbladen wisselen zonder de geschiedenis te vullen, zodat Terug
  // meteen naar de vorige pagina gaat.
  document.querySelectorAll('.xls-tabs a').forEach(function (a) {
    a.addEventListener('click', function (ev) {
      if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button !== 0) return;
      ev.preventDefault();
      location.replace(a.href);
    });
  });

  // Afbeelding: klik om in te zoomen (en weer terug).
  var img = document.querySelector('[data-afb-zoom]');
  if (img) {
    img.addEventListener('click', function (ev) {
      var vlak = img.parentElement;
      var ingezoomd = vlak.classList.toggle('ingezoomd');
      if (ingezoomd) {
        // Naar het aangeklikte punt scrollen.
        var r = img.getBoundingClientRect();
        var fx = (ev.clientX - r.left) / r.width;
        var fy = (ev.clientY - r.top) / r.height;
        requestAnimationFrame(function () {
          vlak.scrollLeft = fx * vlak.scrollWidth - vlak.clientWidth / 2;
          vlak.scrollTop = fy * vlak.scrollHeight - vlak.clientHeight / 2;
        });
      }
    });
    img.addEventListener('error', function () {
      var div = document.createElement('div');
      div.className = 'viewer-fout';
      div.innerHTML = '<b>De afbeelding kan hier niet getoond worden.</b>';
      img.replaceWith(div);
    });
  }
})();
