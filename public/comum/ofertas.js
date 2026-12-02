// Comportamento das páginas de oferta: revelar ao rolar, botão fixo no celular e formulário em passos.
// Sem JS a página continua inteira: o formulário aparece com todos os passos à vista.
(() => {
  const CONFIG = {
    // Só no domínio da NODE o lead vai pro sistema; em localhost fica em modo teste (nada sai da página).
    endpoint: location.hostname.endsWith('agencynode.online') ? 'https://gbmbrjvkayzwhdwnqjpi.supabase.co/functions/v1/receive-external-lead' : '',
    // WhatsApp do comercial (Matheus), só dígitos com DDI. Passado pelo JV em 04/11/2026.
    whatsapp: '5531995194872',
  };

  // Cada anúncio abre a página com ?p=<produto>: o rótulo do herói repete o anúncio e o produto já vem marcado no formulário.
  const ROTULOS = {
    lp: 'Página de oferta com 35% off no Natal',
    site: 'Site com 35% off no Natal',
    loja: 'Loja completa com 35% off no Natal',
    motion: 'Vídeos em motion com 35% off no Natal',
    'trafego-ecommerce': 'Tráfego pago pra loja online',
    'trafego-local': 'Tráfego pago pra negócio local',
  };

  const pagina = document.body;

  const reduzido = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Quem pediu menos movimento não recebe vídeo tocando sozinho.
  if (reduzido) document.querySelectorAll('video[autoplay]').forEach((v) => { v.removeAttribute('autoplay'); v.pause(); });
  const rastrear = (evento, dados, id) => {
    if (typeof window.fbq === 'function') window.fbq('track', evento, dados || {}, id ? { eventID: id } : undefined);
  };

  // Cada serviço que a pessoa realmente vê vira um ViewContent (uma vez por serviço), pra o Meta saber o que interessou.
  if ('IntersectionObserver' in window) {
    // Observa o cabeçalho da seção, não a seção: ela é mais alta que a tela do celular e nunca chegaria a 50% visível.
    const vistos = new IntersectionObserver((entradas) => entradas.forEach((e) => {
      if (!e.isIntersecting) return;
      vistos.unobserve(e.target);
      rastrear('ViewContent', { content_name: e.target.closest('section').id, content_type: 'servico' });
    }), { threshold: .6 });
    document.querySelectorAll('#lojas .cabeca, #sites .cabeca, #paginas .cabeca, #motion .cabeca, #trafego .cabeca').forEach((c) => vistos.observe(c));
  }

  // Só um motion toca por vez: dar play num pausa os outros.
  const motions = [...document.querySelectorAll('video[controls]')];
  motions.forEach((v) => v.addEventListener('play', () => motions.forEach((outro) => { if (outro !== v) outro.pause(); })));

  // Trabalhos rolando dentro da moldura: a duração vem do tamanho da página, e só anda enquanto está na tela.
  const rolaveis = [...document.querySelectorAll('.rolavel')];
  const ajustarDuracao = (img) => {
    const moldura = img.parentElement;
    const curso = (img.naturalHeight / img.naturalWidth) * moldura.clientWidth - moldura.clientHeight;
    img.style.setProperty('--dur', `${Math.min(36, Math.max(8, curso / 60))}s`);
  };
  rolaveis.forEach((img) => { if (img.complete && img.naturalWidth) ajustarDuracao(img); else img.addEventListener('load', () => ajustarDuracao(img), { once: true }); });
  if (rolaveis.length && !reduzido && 'IntersectionObserver' in window) {
    // Observa a moldura, não a imagem: a imagem é muito mais alta que a janela dela e nunca chegaria a 20% visível.
    const olhar = new IntersectionObserver((entradas) => entradas.forEach((e) => e.target.querySelector('.rolavel').classList.toggle('rolando', e.isIntersecting)), { threshold: .2 });
    rolaveis.forEach((img) => olhar.observe(img.parentElement));
  }

  // Revelar ao rolar
  const revelaveis = document.querySelectorAll('.revela');
  if ('IntersectionObserver' in window) {
    const olho = new IntersectionObserver((itens) => {
      for (const item of itens) {
        if (!item.isIntersecting) continue;
        item.target.classList.add('visivel');
        olho.unobserve(item.target);
      }
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
    revelaveis.forEach((el) => olho.observe(el));
  } else {
    revelaveis.forEach((el) => el.classList.add('visivel'));
  }

  // Botão fixo no celular: aparece quando o herói sai da tela e some quando o formulário entra.
  const fixo = document.querySelector('.cta-fixo');
  const heroi = document.querySelector('.heroi');
  const secaoForm = document.querySelector('#comecar');
  if (fixo && heroi && secaoForm && 'IntersectionObserver' in window) {
    let heroiVisivel = true;
    let formVisivel = false;
    const atualizar = () => fixo.classList.toggle('ativo', !heroiVisivel && !formVisivel);
    new IntersectionObserver(([e]) => { heroiVisivel = e.isIntersecting; atualizar(); }).observe(heroi);
    new IntersectionObserver(([e]) => { formVisivel = e.isIntersecting; atualizar(); }, { rootMargin: '0px 0px -30% 0px' }).observe(secaoForm);
  }

  // Formulário em passos
  const form = document.querySelector('#form-lead');
  if (!form) return;
  const passos = [...form.querySelectorAll('.passo')];
  const textoProgresso = form.querySelector('.progresso span');
  const barra = form.querySelector('.progresso-trilho i');
  const obrigado = document.querySelector('.obrigado');
  let atual = 0;

  const mostrar = (indice, focar = true) => {
    indice = Math.min(indice, passos.length - 1);
    atual = indice;
    passos.forEach((p, i) => p.classList.toggle('ativo', i === indice));
    textoProgresso.textContent = `Passo ${indice + 1} de ${passos.length}`;
    barra.style.transform = `scaleX(${(indice + 1) / passos.length})`;
    if (!focar) return;
    const topo = form.getBoundingClientRect().top;
    if (topo < 0 || topo > window.innerHeight * 0.6) form.scrollIntoView({ block: 'start', behavior: reduzido ? 'auto' : 'smooth' });
    const primeiro = passos[indice].querySelector('input:not([type=radio]), input[type=radio]');
    if (primeiro) primeiro.focus({ preventScroll: true });
  };

  const digitos = (v) => v.replace(/\D/g, '');
  // Quem cola "+55 31 9...": o 55 sai antes de cortar em 11 dígitos, senão vira DDD e perde o último número.
  const telefoneNacional = (v) => { let d = digitos(v); if (d.length >= 12 && d.startsWith('55')) d = d.slice(2); return d.slice(0, 11); };
  const telefone = form.querySelector('input[name=whatsapp]');
  telefone.addEventListener('input', () => {
    const d = telefoneNacional(telefone.value);
    let v = d;
    if (d.length > 2) v = `(${d.slice(0, 2)}) ${d.slice(2)}`;
    if (d.length > 7) v = `(${d.slice(0, 2)}) ${d.slice(2, d.length - 4)}-${d.slice(-4)}`;
    telefone.value = v;
  });

  const validar = (passo) => {
    const erro = passo.querySelector('.erro');
    let mensagem = '';
    passo.querySelectorAll('input[aria-invalid]').forEach((c) => c.removeAttribute('aria-invalid'));
    const grupo = passo.querySelector('[data-grupo]');
    if (grupo && !grupo.querySelector('input:checked')) mensagem = 'Marca pelo menos uma opção pra continuar.';
    for (const campo of passo.querySelectorAll('input[required]')) {
      if (campo.type === 'radio') {
        if (!passo.querySelector(`input[name="${campo.name}"]:checked`)) { mensagem = 'Escolhe uma opção pra continuar.'; break; }
        continue;
      }
      const valor = campo.value.trim();
      if (campo.name === 'whatsapp') {
        const n = digitos(valor).length;
        if (n < 10 || n > 11) { mensagem = 'Confere o WhatsApp com DDD. Ex.: (11) 99999-8888.'; campo.setAttribute('aria-invalid', 'true'); campo.focus(); break; }
      } else if (valor.length < 2) {
        mensagem = campo.dataset.erro || 'Preenche esse campo pra continuar.'; campo.setAttribute('aria-invalid', 'true'); campo.focus(); break;
      }
    }
    erro.textContent = mensagem;
    return !mensagem;
  };

  form.addEventListener('click', (e) => {
    const botao = e.target.closest('[data-acao]');
    if (!botao) return;
    if (botao.dataset.acao === 'avancar' && validar(passos[atual])) mostrar(atual + 1);
    if (botao.dataset.acao === 'voltar' && atual > 0) mostrar(atual - 1);
  });

  // Enter num campo de texto avança em vez de enviar o formulário inteiro.
  form.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT' || atual === passos.length - 1) return;
    e.preventDefault();
    if (validar(passos[atual])) mostrar(atual + 1);
  });

  // Tocar numa opção já leva ao próximo passo (menos um toque no celular).
  // Só com dedo ou mouse: no teclado, a seta troca de opção e não pode pular o passo.
  let porToque = false;
  form.addEventListener('pointerdown', (e) => { porToque = Boolean(e.target.closest('.opcao')); });
  form.addEventListener('change', (e) => {
    if (e.target.type !== 'radio' || atual === passos.length - 1 || !porToque) return;
    porToque = false;
    passos[atual].querySelector('.erro').textContent = '';
    // Só avança se a pessoa ainda estiver neste passo quando o timer disparar (toque + Continuar rápido avançava duas vezes).
    const de = atual;
    window.setTimeout(() => { if (atual === de) mostrar(de + 1); }, reduzido ? 0 : 220);
  });

  // Desafio anti-robô (Cloudflare Turnstile, modo invisível): só existe quando data-turnstile no <html> tem a chave do site.
  // O servidor exige o token quando o segredo dele está configurado; os dois ligam juntos.
  const desafio = (() => {
    const chave = document.documentElement.dataset.turnstile;
    if (!chave) return { ativo: false, token: () => '' };
    const caixa = document.createElement('div');
    caixa.className = 'desafio';
    passos[passos.length - 1].querySelector('.consentimento').before(caixa);
    let id = null;
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => { id = window.turnstile.render(caixa, { sitekey: chave, size: 'flexible', appearance: 'interaction-only', language: 'pt-br' }); };
    document.head.append(script);
    return { ativo: true, token: () => (window.turnstile && id !== null ? window.turnstile.getResponse(id) : '') };
  })();

  const escolhido = (nome) => [...form.querySelectorAll(`input[name="${nome}"]:checked`)]
    .map((campo) => campo.nextElementSibling.textContent.trim()).join(', ');
  // O servidor recebe os valores e é dono dos rótulos; os rótulos aqui só servem pro resumo na tela e no WhatsApp.
  const valores = (nome) => [...form.querySelectorAll(`input[name="${nome}"]:checked`)].map((campo) => campo.value);
  const cookie = (nome) => (document.cookie.split('; ').find((c) => c.startsWith(`${nome}=`)) || '').slice(nome.length + 1);

  // Produto marcado pelo anúncio (?p=) ou pelo botão do cartão (data-produto).
  const marcar = (produto) => {
    const caixa = form.querySelector(`input[name=produtos][value="${produto}"]`);
    if (caixa) caixa.checked = true;
  };
  const daUrl = new URLSearchParams(window.location.search).get('p');
  if (daUrl && ROTULOS[daUrl]) {
    marcar(daUrl);
    const rotulo = document.querySelector('[data-rotulo-heroi]');
    if (rotulo) rotulo.textContent = ROTULOS[daUrl];
  }
  document.addEventListener('click', (e) => {
    const botao = e.target.closest('[data-produto]');
    if (botao) marcar(botao.dataset.produto);
  });

  const montarResumo = (dados) => [
    `Oi! Vim pela página "${pagina.dataset.ofertaNome}" da NODE e preenchi o formulário.`,
    '',
    `Nome: ${dados.nome}`,
    `Área: ${dados.area}`,
    `Quero: ${dados.produtos}`,
    `Maior dificuldade: ${dados.dificuldade}`,
    `Faturamento: ${dados.faturamento}`,
    `Quem decide: ${dados.decisor}`,
  ].join('\n');

  const concluir = (dados) => {
    form.hidden = true;
    obrigado.querySelector('[data-nome]').textContent = dados.nome.split(' ')[0];
    obrigado.querySelector('.resumo').innerHTML = '';
    for (const [rotulo, valor] of [['Área', dados.area], ['Quer', dados.produtos], ['Maior dificuldade', dados.dificuldade], ['Faturamento', dados.faturamento], ['Quem decide', dados.decisor]]) {
      const li = document.createElement('li');
      const b = document.createElement('b');
      b.textContent = `${rotulo}: `;
      li.append(b, document.createTextNode(valor));
      obrigado.querySelector('.resumo').append(li);
    }
    const zap = obrigado.querySelector('[data-whatsapp]');
    if (CONFIG.whatsapp) {
      zap.href = `https://wa.me/${CONFIG.whatsapp}?text=${encodeURIComponent(montarResumo(dados))}`;
      zap.addEventListener('click', () => rastrear('Contact'));
    } else {
      zap.removeAttribute('href');
      zap.setAttribute('aria-disabled', 'true');
      zap.classList.add('pendente');
      zap.querySelector('span').textContent = 'WhatsApp do comercial a definir';
    }
    obrigado.classList.add('ativo');
    obrigado.querySelector('h3').focus();
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validar(passos[atual])) return;
    const fd = new FormData(form);
    const url = new URL(window.location.href);
    const nome = String(fd.get('nome') || '').trim();
    const dados = {
      area: valores('area')[0],
      produtos: valores('produtos'),
      dificuldade: valores('dificuldade')[0],
      faturamento: valores('faturamento')[0],
      decisor: valores('decisor')[0],
      nome,
      whatsapp: telefoneNacional(String(fd.get('whatsapp') || '')),
      oferta: pagina.dataset.oferta,
      pagina: url.origin + url.pathname,
      event_id: (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()),
    };
    for (const chave of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid']) {
      if (url.searchParams.get(chave)) dados[chave] = url.searchParams.get(chave).slice(0, 200);
    }
    // Cookies do pixel: com eles o Meta casa o lead do servidor com quem clicou no anúncio.
    const fbp = cookie('_fbp');
    const fbc = cookie('_fbc') || (dados.fbclid ? `fb.1.${Date.now()}.${dados.fbclid}` : '');
    if (fbp) dados.fbp = fbp;
    if (fbc) dados.fbc = fbc;
    if (document.referrer) dados.referrer = document.referrer.slice(0, 300);
    if (desafio.ativo) {
      dados.turnstile = desafio.token();
      if (!dados.turnstile) { passos[atual].querySelector('.erro').textContent = 'Espera um segundo e tenta de novo: a verificação ainda não terminou.'; return; }
    }
    // Versão legível, só pra tela de obrigado e pro WhatsApp.
    const legivel = { nome, area: escolhido('area'), produtos: escolhido('produtos'), dificuldade: escolhido('dificuldade'), faturamento: escolhido('faturamento'), decisor: escolhido('decisor') };

    // Robô que preencheu o campo escondido vê a tela de obrigado e nada é gravado.
    if (String(fd.get('site_empresa') || '')) { concluir(legivel); return; }

    const enviar = form.querySelector('button[type=submit]');
    const erro = passos[atual].querySelector('.erro');
    enviar.disabled = true;
    erro.textContent = '';
    try {
      if (CONFIG.endpoint) {
        const resposta = await fetch(CONFIG.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(dados),
          signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined,
        });
        if (!resposta.ok) throw new Error(`HTTP ${resposta.status}`);
      } else {
        console.info('[modo teste] lead não enviado:', dados);
      }
      rastrear('Lead', { content_name: dados.oferta, content_category: dados.produtos.join(',') }, dados.event_id);
      concluir(legivel);
    } catch {
      erro.textContent = 'Não deu pra enviar agora. Tenta de novo em alguns segundos.';
      enviar.disabled = false;
    }
  });

  mostrar(0, false);
})();
