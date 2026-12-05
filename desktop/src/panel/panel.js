(() => {
  const $ = id => document.getElementById(id)
  const request = (name, input) => window.packdeckRequest(name, input)
  const state = { data: null, view: 'profiles', selected: '', pack: '', target: '', search: '', filter: 'all', add: false, create: false, source: '', folders: '', name: '', error: '', notice: '', reload: [], busy: false, confirmPack: '', confirmRestore: false, fingerprints: null, reader: null, files: [], file: '', text: '', mode: 'rendered' }
  const ICONS = {
    profiles: '<path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="m3 13 9 5 9-5"/>',
    library: '<path d="M4 4h4v16H4zM10 4h4v16h-4z"/><path d="m16 5 3.5-1 3 15-3.5 1z"/>',
    settings: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M7 12h10"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    back: '<path d="m15 18-6-6 6-6"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
    file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>',
    lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    warn: '<path d="M12 3 2 20h20L12 3Z"/><path d="M12 10v4M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'
  }
  function icon(name, size = 14) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    for (const [key, value] of Object.entries({ width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(key, String(value))
    svg.innerHTML = ICONS[name]
    return svg
  }
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue
      if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value)
      else if (key === 'class') node.className = value
      else if (key === 'disabled') node.disabled = true
      else if (key === 'value') node.value = value
      else node.setAttribute(key, String(value))
    }
    for (const child of children.flat()) if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)))
    return node
  }
  const div = (cls, ...children) => el('div', { class: cls }, ...children)
  const span = (cls, ...children) => el('span', { class: cls }, ...children)
  const button = (content, fn, attrs = {}) => el('button', { type: 'button', ...attrs, disabled: state.busy || attrs.disabled, onClick: fn }, content)
  const iconButton = (name, label, fn, attrs = {}) => button(icon(name, attrs.size || 14), fn, { class: `icon-btn${attrs.small ? ' sm' : ''}`, 'aria-label': label, title: label, ...attrs, size: null, small: null })
  const badge = (text, kind = '') => span(`badge${kind ? ` ${kind}` : ''}`, text)
  const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`
  const field = (placeholder, key, type = 'text') => el('input', { id: `input-${key}`, class: 'field', type, placeholder, 'aria-label': placeholder, value: state[key], onInput: e => { state[key] = e.target.value; if (key === 'search') render() } })
  const switcher = (checked, name, fn, disabled = false, large = false) => button('', fn, { class: `switch${large ? ' lg' : ''}`, role: 'switch', 'aria-label': name, 'aria-checked': String(checked), disabled })

  // The engine reports each agent's reload step as "Agent: run …" or "Agent: start a …", and the three agents Packdeck
  // switches get a chip each. Other lines it starts with an agent's name, such as a Codex plugin it cannot manage,
  // are long warnings that go to the plain notice, where they wrap. The sidebar always shows Grok as scan only,
  // so the engine's fixed Grok line is not repeated.
  const RELOAD_AGENTS = ['Claude Code', 'Codex', 'Antigravity']
  function report(result) {
    const value = result?.report ?? result
    const reload = [], lines = []
    for (const effect of value?.effects ?? []) {
      const agent = RELOAD_AGENTS.find(name => effect.startsWith(`${name}: `))
      const step = agent && effect.slice(agent.length + 2)
      if (step && /^(?:run |start a )/.test(step)) reload.push({ agent, step })
      else if (!effect.startsWith('Grok Build: profile and skill switches are unavailable')) lines.push(effect)
    }
    for (const item of value?.commands ?? []) if (item.code !== 0) lines.push(`${item.command}: ${item.stderr || item.stdout}`)
    return { reload, notice: lines.join('\n') }
  }
  const shortStep = step => step.replace(/^run /, '').replace(/^start a /, '')
  async function run(action) {
    if (state.busy) return
    state.busy = true; state.error = ''; state.notice = ''; render()
    try {
      const result = report(await action())
      state.notice = result.notice
      if (result.reload.length) state.reload = result.reload
      state.data = await request('packdeck.snapshot')
    } catch (error) { state.error = error?.message || String(error) }
    finally { state.busy = false; render() }
  }

  const profiles = () => state.data?.profiles || []
  const packs = () => state.data?.packs || []
  const packFor = id => packs().find(p => p.id === id)
  const profileFor = name => profiles().find(p => p.name === name)
  const current = () => profileFor(state.target)
  const memberSkills = p => p.members.flatMap(m => (packFor(m.packId)?.skills || []).filter(s => !m.skillName || m.skillName === s.name))
  const summary = p => `${count(memberSkills(p).length, 'skill')} · ${count(p.members.filter(m => !m.skillName).length, 'whole pack')}`
  const enabled = (pack, name) => state.data?.switches.find(s => s.packId === pack && s.name === name)?.enabled !== false
  const grokOnly = pack => pack?.id === 'installed:grok'
  const inProfile = (p, pack, skill) => p?.members.some(m => m.packId === pack && (!m.skillName || m.skillName === skill))
  const clashes = () => state.data?.clashes || []
  const clashIn = (profile, skill) => clashes().some(c => c.name === skill && c.profiles.includes(profile))
  function packBadge(p) {
    if (grokOnly(p)) return span('badge warn', icon('lock', 11), 'Grok · read-only')
    if (p.libraryOnly) return badge('Library-only')
    if (p.id.startsWith('installed:')) return badge('Installed', 'accent')
    if (p.commit) return badge(`@${p.commit.slice(0, 7)}`, 'mono')
    return badge('Local')
  }
  function ensureTarget() { if (!current()) state.target = (profileFor(state.selected) || profiles()[0])?.name || '' }
  function addMember(pack, skill) {
    if (!current()) { state.error = 'Create a profile first to add skills.'; render(); return }
    void run(() => request('packdeck.profile.add', { name: state.target, pack, ...(skill ? { skill } : {}) }))
  }
  function toggleSkill(pack, name) { void run(() => request('packdeck.skill.switch', { name, pack, enabled: !enabled(pack, name) })) }
  function go(view) { state.view = view; state.reader = null; state.confirmPack = ''; state.confirmRestore = false; render() }
  async function readFile(file) {
    state.file = file; state.text = null
    await run(async () => { const result = await request('packdeck.read', { pack: state.reader.pack, skill: state.reader.skill, file }); state.text = result.text ?? '' })
  }
  async function openReader(pack, skill) {
    state.reader = { pack, skill, from: state.view }; state.files = []; state.file = ''; state.text = null; state.mode = 'rendered'
    await run(async () => { const result = await request('packdeck.read', { pack, skill }); state.files = result.files; if (state.files.length) { state.file = state.files.includes('SKILL.md') ? 'SKILL.md' : state.files[0]; const content = await request('packdeck.read', { pack, skill, file: state.file }); state.text = content.text ?? '' } })
  }
  const startCreate = () => { state.view = 'profiles'; state.reader = null; state.create = true; render(); $('input-name')?.focus() }
  const startAdd = () => { state.add = true; render(); $('input-source')?.focus() }
  const scan = () => void run(async () => { const result = await request('packdeck.scan'); forgetDescriptions(); state.view = 'library'; state.reader = null; return result })
  // Library rows show each skill's front-matter description, which the snapshot does not carry. The engine answers
  // requests one at a time, so the panel reads one SKILL.md at a time, only for rows on screen, and never while a
  // foreground request runs; each render replaces the waiting list, so leaving a pack stops its reads. A read fills in
  // its own row rather than redrawing the window, and a failed read shows nothing. Refresh, Scan and Add forget every
  // description, because each can change a pack's files.
  const descriptions = new Map()
  const descriptionKey = (pack, skill) => `${pack}\n${skill}`
  // A redraw while a read is in flight queues that skill again; it is skipped once its answer is in. A read from before
  // Refresh is stale, so its skill stays unread and is read afresh. cells holds this render's description cells by key.
  let wanted = [], reading = false, generation = 0, cells = new Map()
  function forgetDescriptions() { descriptions.clear(); generation++ }
  function loadDescriptions(pack, skills) {
    wanted = skills.filter(s => !descriptions.has(descriptionKey(pack.id, s.name))).map(s => ({ pack: pack.id, skill: s.name }))
    void readDescription()
  }
  async function readDescription() {
    while (wanted.length && descriptions.has(descriptionKey(wanted[0].pack, wanted[0].skill))) wanted.shift()
    if (reading || state.busy || !wanted.length) return
    const { pack, skill } = wanted.shift(), key = descriptionKey(pack, skill), at = generation
    reading = true
    let description = ''
    try { description = frontMatter((await request('packdeck.read', { pack, skill, file: 'SKILL.md' }))?.text ?? '').description } catch {}
    if (at === generation) {
      descriptions.set(key, description)
      const cell = cells.get(key)
      if (description && cell?.isConnected && !cell.querySelector('.sub')) cell.append(div('sub', description))
    }
    reading = false
    void readDescription()
  }

  function sidebar() {
    const active = profiles().filter(p => p.on).length
    const brandCount = $('active-count')
    brandCount.textContent = active ? `${active} on` : 'All off'; brandCount.className = `badge${active ? ' ok' : ''}`
    const view = state.reader ? state.reader.from : state.view
    $('nav').replaceChildren(...[['profiles', 'Profiles', profiles().length], ['library', 'Library', packs().length], ['settings', 'Settings', '']].map(([id, name, n]) => button([icon(id, 16), span('label', name), span('count', n)], () => go(id), { 'aria-current': view === id ? 'page' : null, title: name, 'data-focus-key': `nav:${id}` })))
    const hint = name => state.reload.find(r => r.agent === name)
    $('agents').replaceChildren(span('cap', 'Agents'), ...RELOAD_AGENTS.map(name => el('div', { class: 'agent', title: name }, el('i'), span('', name), hint(name) ? el('em', { title: hint(name).step }, shortStep(hint(name).step)) : null)), el('div', { class: 'agent warn', title: 'Grok Build: scan only' }, el('i'), span('', 'Grok Build'), el('em', null, 'scan only')))
  }
  function top() {
    const tools = [iconButton('scan', 'Scan installed agent skills', scan), iconButton('refresh', 'Refresh', () => void run(async () => { forgetDescriptions() }))]
    const add = button([icon('plus', 13), 'Add pack'], () => { if (state.add) { state.add = false; render() } else startAdd() }, { id: 'open-add', class: 'btn primary', 'aria-expanded': String(state.add) })
    if (state.reader) {
      const r = state.reader
      return [button([icon('back', 13), r.from === 'profiles' ? 'Profiles' : 'Library'], () => { state.reader = null; render() }, { class: 'btn ghost sm', 'aria-label': `Back to ${r.from === 'profiles' ? 'Profiles' : 'Library'}` }), span('sub', `/ ${r.pack} /`), el('h1', null, r.skill), div('actions', ...tools, add)]
    }
    if (state.view === 'profiles') return [el('h1', null, 'Profiles'), span('sub', 'Profiles that are on stack together'), div('actions', ...tools, button([icon('plus', 13), 'New profile'], () => { if (state.create) { state.create = false; render() } else startCreate() }, { class: 'btn', 'aria-expanded': String(state.create), 'data-focus-key': 'new-profile' }), add)]
    if (state.view === 'library') return [el('h1', null, 'Library'), span('sub', `${count(packs().length, 'pack')} · ${count(packs().reduce((n, p) => n + p.skills.length, 0), 'skill')}`), div('actions', ...tools, add)]
    return [el('h1', null, 'Settings'), div('actions', ...tools, add)]
  }
  function addForm() {
    if (!state.add) return []
    const submit = () => void run(async () => { const source = state.source.trim(); if (!source) throw new Error('Enter a GitHub link or folder.'); const result = await request('packdeck.add', { source, folders: state.folders.split(',').map(s => s.trim()).filter(Boolean) }); forgetDescriptions(); state.pack = result.id; state.source = ''; state.folders = ''; state.add = false; state.view = 'library'; state.reader = null })
    return [el('form', { class: 'card add-form', 'aria-label': 'Add pack to library', onSubmit: e => { e.preventDefault(); submit() } }, field('GitHub link or local folder', 'source'), field('Optional skill folders (comma separated)', 'folders'), el('button', { type: 'submit', class: 'btn primary', disabled: state.busy }, 'Add to library'), button('Cancel', () => { state.add = false; render() }, { class: 'btn' }))]
  }

  function empty(kind) {
    const library = kind === 'library'
    return div('empty', div('icon', icon(library ? 'library' : 'profiles', 22)), el('b', null, library ? 'Your library is empty' : 'No profiles yet'), span('', library ? 'Add a GitHub link or a folder, or scan the skills your agents already have.' : packs().length ? 'Create a profile to stack whole packs or single skills.' : 'Add a pack to your library, then build a profile from its skills.'),
      div('actions', !library && packs().length ? button([icon('plus', 13), 'Create first profile'], startCreate, { class: 'btn primary' }) : button([icon('plus', 13), 'Add pack to library'], startAdd, { class: 'btn primary' }), button([icon('scan', 13), 'Scan installed skills'], scan, { class: 'btn' }), !library && !packs().length ? button('Create first profile', startCreate, { class: 'btn' }) : null))
  }
  function profileView() {
    const createRow = state.create ? el('form', { class: 'row', onSubmit: e => { e.preventDefault(); create() } }, field('New profile name', 'name'), el('button', { type: 'submit', class: 'btn primary sm', disabled: state.busy }, 'Create')) : null
    const create = () => void run(async () => { const name = state.name.trim(); if (!name) throw new Error('Enter a profile name.'); await request('packdeck.profile.create', { name }); state.name = ''; state.create = false; state.selected = state.target = name })
    if (!profiles().length) return state.create ? [div('list', div('list-head', span('cap', '0 profiles'), createRow)), div('detail', empty('profiles'))] : [empty('profiles')]
    const p = profileFor(state.selected) || profiles()[0]; state.selected = p.name; listShows = profiles().map(q => q.name).join('\n')
    const rows = el('ul', { class: 'rows', 'aria-label': 'Profiles' }, ...profiles().map(q => el('li', { class: q.name === p.name ? 'selected' : '' },
      button([el('b', null, q.name), span('sub', summary(q))], () => { state.selected = state.target = q.name; render() }, { class: 'row-main', 'aria-current': q.name === p.name ? 'true' : null, 'data-focus-key': `profile:${q.name}` }),
      clashes().some(c => c.profiles.includes(q.name)) ? badge('clash', 'warn') : null,
      switcher(q.on, `Switch ${q.name}`, () => void run(() => request('packdeck.profile.switch', { name: q.name, enabled: !q.on })), false))))
    const remove = m => () => void run(() => request('packdeck.profile.remove', { name: p.name, pack: m.packId, ...(m.skillName ? { skill: m.skillName } : {}) }))
    const whole = p.members.filter(m => !m.skillName), single = p.members.filter(m => m.skillName)
    const wholeCards = whole.map(m => { const pack = packFor(m.packId); return div('card', div('card-head', el('b', null, m.packId), span('sub', pack?.author || ''), pack ? packBadge(pack) : null, span('grow'), button('Remove', remove(m), { class: 'btn ghost sm', 'aria-label': `Remove ${m.packId} from ${p.name}`, 'data-focus-key': `member-remove:${p.name}:${m.packId}:` })), div('card-body', ...(pack?.skills || []).map(s => button([icon('file', 12), s.name], () => void openReader(s.packId, s.name), { class: `chip wrap${clashIn(p.name, s.name) ? ' warn' : ''}`, 'aria-label': `Read ${s.name}`, 'data-focus-key': `profile-reader:${p.name}:${s.packId}:${s.name}` })))) })
    const singleTable = single.length ? div('card', el('table', { class: 'table' }, el('tbody', null, ...single.map(m => el('tr', null, el('td', null, button(m.skillName, () => void openReader(m.packId, m.skillName), { class: 'link', 'data-focus-key': `profile-reader:${p.name}:${m.packId}:${m.skillName}` }), badge(m.packId, 'wrap'), clashIn(p.name, m.skillName) ? badge('clash', 'warn') : null), el('td', { class: 'end' }, iconButton('x', `Remove ${m.skillName} from ${p.name}`, remove(m), { small: true, size: 12, 'data-focus-key': `member-remove:${p.name}:${m.packId}:${m.skillName}` }))))))) : null
    return [div('list', div('list-head', span('cap', count(profiles().length, 'profile')), createRow), rows),
      div('detail', div('detail-head', div('', el('h2', null, p.name), div('sub', summary(p))), div('actions', badge(p.on ? 'On' : 'Off', p.on ? 'ok' : ''), switcher(p.on, `Switch ${p.name}`, () => void run(() => request('packdeck.profile.switch', { name: p.name, enabled: !p.on })), false, true))),
        whole.length ? div('section', span('cap', 'Whole packs'), ...wholeCards) : null,
        single.length ? div('section', span('cap', 'Single skills'), singleTable) : null,
        !p.members.length ? div('note', 'No packs or skills in this profile yet.') : null,
        div('', button([icon('plus', 13), 'Add skills from Library'], () => { state.target = p.name; go('library') }, { class: 'btn' })))]
  }
  function libraryView() {
    if (!packs().length) return [empty('library')]
    ensureTarget()
    const query = state.search.toLowerCase().trim()
    const shown = []
    for (const p of packs()) {
      const installed = p.id.startsWith('installed:'), github = Boolean(p.commit)
      if (state.filter === 'installed' && !installed || state.filter === 'github' && !github) continue
      const matches = p.skills.filter(s => (state.filter !== 'overrides' || !enabled(p.id, s.name)) && (!query || `${p.id} ${p.author} ${s.name}`.toLowerCase().includes(query)))
      if (state.filter === 'overrides' && !matches.length || query && !`${p.id} ${p.author}`.toLowerCase().includes(query) && !matches.length) continue
      shown.push({ pack: p, skills: query || state.filter === 'overrides' ? matches : p.skills })
    }
    const head = div('list-head', div('search', icon('search', 13), field('Search packs and skills', 'search', 'search')), div('filters', ...[['all', 'All'], ['github', 'GitHub'], ['installed', 'Installed'], ['overrides', 'Overrides']].map(([value, name]) => button(name, () => { state.filter = value; render() }, { 'aria-pressed': String(state.filter === value), 'data-focus-key': `filter:${value}` }))))
    listShows = shown.map(x => `${x.pack.id}:${x.skills.length}`).join(' ')
    const selected = shown.find(x => x.pack.id === state.pack) || shown[0]
    if (selected) state.pack = selected.pack.id
    const rows = shown.length ? el('ul', { class: 'rows', 'aria-label': 'Packs' }, ...shown.map(({ pack: q }) => el('li', { class: q.id === state.pack ? 'selected' : '' }, button([el('b', null, q.id), span('sub', `${q.author} · ${count(q.skills.length, 'skill')}`)], () => { state.pack = q.id; state.confirmPack = ''; render() }, { class: 'row-main', 'aria-current': q.id === state.pack ? 'true' : null, 'data-focus-key': `pack:${q.id}` }), packBadge(q)))) : div('rows', div('note', 'No packs or skills match this filter.'))
    return [div('list', head, rows), div('detail', ...(selected ? packDetail(selected.pack, selected.skills) : []))]
  }
  function packDetail(p, skills) {
    const target = current()
    const out = [div('detail-head', div('', el('h2', null, p.id), div('sub', `${p.author} · ${p.source}`)), div('actions', packBadge(p)))]
    if (grokOnly(p)) out.push(div('note', icon('lock'), 'Grok Build skills are scan only. Packdeck reads them and leaves Grok settings alone.'))
    else if (p.libraryOnly) out.push(div('note', 'This pack is available in the library only.'))
    else if (target) {
      const whole = target.members.some(m => m.packId === p.id && !m.skillName)
      out.push(div('note target', span('', 'Add to'), el('select', { class: 'field', 'aria-label': 'Profile to add to', onChange: e => { state.target = e.target.value; render() } }, profiles().map(q => el('option', { value: q.name, ...(q.name === state.target ? { selected: 'selected' } : {}) }, q.name))), span('grow'), button([icon('plus', 13), whole ? 'Whole pack added' : 'Whole pack'], () => addMember(p.id), { class: 'btn sm', disabled: whole, 'aria-label': whole ? `Whole pack added to ${target.name}` : `Add whole pack to ${target.name}`, 'data-focus-key': `pack-add:${p.id}` })))
    } else out.push(div('note', 'Create a profile to add skills from this pack.', button([icon('plus', 13), 'New profile'], startCreate, { class: 'btn sm' })))
    if (!p.libraryOnly) loadDescriptions(p, skills)
    if (!p.libraryOnly && skills.length) out.push(div('card', el('table', { class: 'table' }, el('tbody', null, ...skills.map(s => {
      const inside = inProfile(target, p.id, s.name), taken = !inside && target && memberSkills(target).some(x => x.name === s.name)
      const add = grokOnly(p) || !target ? null : inside ? badge(`In ${target.name}`, 'ok wrap') : taken ? el('span', { class: 'badge warn', title: 'This profile already holds a skill with this name' }, 'Name taken') : button([icon('plus', 12), 'Add'], () => addMember(p.id, s.name), { class: 'btn sm', 'aria-label': `Add ${s.name} to ${target.name}`, 'data-focus-key': `skill-add:${p.id}:${s.name}` })
      const description = descriptions.get(descriptionKey(p.id, s.name))
      const cell = el('td', null, button(s.name, () => void openReader(p.id, s.name), { class: 'link', 'data-focus-key': `library-reader:${p.id}:${s.name}` }), enabled(p.id, s.name) ? null : badge('off'), description ? div('sub', description) : null)
      cells.set(descriptionKey(p.id, s.name), cell)
      return el('tr', null, cell, el('td', { class: 'end' }, add), el('td', { class: 'end' }, switcher(enabled(p.id, s.name), grokOnly(p) ? `${s.name} is locked to protect Grok settings` : `Switch ${s.name}`, () => toggleSkill(p.id, s.name), grokOnly(p))))
    })))))
    const lock = profiles().find(profile => profile.members.some(m => m.packId === p.id))
    const switched = state.data?.switches.some(s => s.packId === p.id)
    if (state.confirmPack === p.id) out.push(div('foot', span('confirm', `Remove ${p.id} from the library? Its source files stay.`), button('Confirm remove', () => void run(async () => { await request('packdeck.pack.remove', { pack: p.id }); state.confirmPack = ''; state.pack = '' }), { class: 'btn danger sm' }), button('Cancel', () => { state.confirmPack = ''; render() }, { class: 'btn sm' })))
    else out.push(div('foot', span('', lock ? `In ${lock.name}. Remove it from the profile first.` : switched ? 'Has a skill switch. Restore settings first.' : p.source), button('Remove pack', () => { state.confirmPack = p.id; render() }, { class: 'btn danger sm', disabled: Boolean(lock || switched), 'data-focus-key': `pack-remove:${p.id}` })))
    return out
  }

  function frontMatter(text) {
    const lines = text.replace(/\r\n?/g, '\n').split('\n')
    let description = ''
    if (lines[0] === '---') {
      const end = lines.indexOf('---', 1)
      if (end > 0) {
        const body = lines.slice(1, end), at = body.findIndex(item => /^description:/i.test(item))
        if (at >= 0) description = yamlValue(body[at].replace(/^description:\s*/i, ''), body.slice(at + 1))
        lines.splice(0, end + 1)
      }
    }
    return { description, lines }
  }
  // A YAML value may go on over indented lines: a | block keeps its line breaks, while a > block and a plain or quoted
  // value fold lines into spaces and keep a blank line as a break. Indentation inside a block is not kept.
  function yamlValue(first, rest) {
    const more = []
    for (const item of rest) { if (item.trim() && !/^\s/.test(item)) break; more.push(item.trim()) }
    while (more.length && !more[more.length - 1]) more.pop()
    const block = /^([|>])(?:[+-]?\d?|\d[+-])\s*(?:#.*)?$/.exec(first)
    if (block?.[1] === '|') return more.join('\n')
    const fold = items => items.join('\n').split(/\n{2,}/).map(part => part.replace(/\n/g, ' ')).join('\n')
    return block ? fold(more) : fold([first.trim(), ...more]).replace(/^(['"])([\s\S]*)\1$/, '$2')
  }
  function markdown(text) {
    const container = div('document')
    const { description, lines } = frontMatter(text)
    if (description) container.append(el('div', { class: 'lead' }, description))
    function inline(parent, value) {
      const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g
      let last = 0
      for (const match of value.matchAll(pattern)) {
        parent.append(document.createTextNode(value.slice(last, match.index)))
        const token = match[0]
        if (token.startsWith('`')) parent.append(el('code', null, token.slice(1, -1)))
        else if (token.startsWith('**')) parent.append(el('strong', null, token.slice(2, -2)))
        else if (token.startsWith('*')) parent.append(el('em', null, token.slice(1, -1)))
        else parent.append(document.createTextNode(`${token.slice(1, token.indexOf(']'))} (${token.slice(token.indexOf('(') + 1, -1)})`))
        last = match.index + token.length
      }
      parent.append(document.createTextNode(value.slice(last)))
    }
    let paragraph = [], list = null, pre = null
    const flush = () => { if (paragraph.length) { const p = el('p'); inline(p, paragraph.join(' ')); container.append(p); paragraph = [] } }
    for (const line of lines) {
      if (/^\s*```/.test(line)) { flush(); list = null; if (pre) pre = null; else { pre = el('pre'); container.append(pre) } continue }
      if (pre) { pre.append(document.createTextNode(`${line}\n`)); continue }
      if (!line.trim()) { flush(); list = null; continue }
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
      if (heading) { flush(); list = null; const h = el(`h${heading[1].length}`); inline(h, heading[2]); container.append(h); continue }
      const item = /^\s*(?:([-+*])\s+|(\d+)\.\s+)(.*)$/.exec(line)
      if (item) {
        flush(); const tag = item[2] ? 'ol' : 'ul'
        if (!list || list.tagName.toLowerCase() !== tag) { list = el(tag); container.append(list) }
        const li = el('li'); inline(li, item[3]); list.append(li); continue
      }
      list = null; paragraph.push(line.trim())
    }
    flush(); return container
  }
  function readerView() {
    ensureTarget()
    const r = state.reader, p = packFor(r.pack), grok = grokOnly(p), target = current()
    const isMarkdown = /\.(?:md|markdown)$/i.test(state.file)
    const raw = state.mode === 'raw' || !isMarkdown
    const holders = profiles().filter(q => inProfile(q, r.pack, r.skill))
    const override = state.data?.switches.find(item => item.packId === r.pack && item.name === r.skill)
    const copy = async () => { try { await navigator.clipboard.writeText(state.text); state.notice = 'Copied' } catch (error) { state.error = error?.message || String(error) } render() }
    const meta = div('meta',
      div('', el('h2', null, r.skill), div('sub', `${r.pack} · ${p?.author || 'Skill'}`)),
      div('section', span('cap', 'Files'), div('files', ...state.files.map(file => button([icon('file', 12), file], () => void readFile(file), { 'aria-pressed': String(state.file === file), 'data-focus-key': `file:${file}` })))),
      div('section', span('cap', 'Skill switch'), div('line', switcher(enabled(r.pack, r.skill), grok ? `${r.skill} is locked to protect Grok settings` : `Switch ${r.skill}`, () => toggleSkill(r.pack, r.skill), grok), span('sub', grok ? 'Grok Build: scan only' : override ? override.enabled ? 'Packdeck switched it on' : 'Packdeck switched it off' : 'No Packdeck switch: profiles decide'))),
      div('section', span('cap', 'In profiles'), div('badges', ...(holders.length ? holders.map(q => badge(`${q.name} · ${q.on ? 'on' : 'off'}`, q.on ? 'ok wrap' : 'wrap')) : [span('sub', 'None yet')])), grok || !target || inProfile(target, r.pack, r.skill) ? null : memberSkills(target).some(x => x.name === r.skill) ? el('span', { class: 'badge warn wrap', title: `${target.name} already holds a skill with this name` }, `Name taken in ${target.name}`) : button([icon('plus', 12), `Add to ${target.name}`], () => addMember(r.pack, r.skill), { class: 'btn sm wrap' })))
    const content = state.file ? raw ? div('document', el('pre', { class: 'raw' }, state.text)) : markdown(state.text ?? '') : div('document', span('sub', state.files.length ? 'No file selected.' : 'This skill has no files to show.'))
    const doc = div('doc', div('doc-bar', el('code', null, state.file || 'No file'), span('grow'), div('segment', button('Rendered', () => { state.mode = 'rendered'; render() }, { 'aria-pressed': String(!raw), disabled: !isMarkdown, 'data-focus-key': 'mode:rendered' }), button('Raw', () => { state.mode = 'raw'; render() }, { 'aria-pressed': String(raw), disabled: !isMarkdown, 'data-focus-key': 'mode:raw' })), button([icon('copy', 13), 'Copy'], copy, { class: 'btn sm', disabled: state.text == null })), div('doc-scroll', content))
    return [meta, doc]
  }
  function settingsView() {
    const setting = state.data?.singleSkillSwitch === 'on'
    const row = (title, detail, ...actions) => div('setting', div('text', el('b', null, title), span('sub', detail)), div('actions', ...actions))
    const agents = [['Claude Code', 'Full', 'Run /reload-plugins'], ['Codex', 'Full', 'Start a new session'], ['Antigravity', 'Full', 'Start a new conversation'], ['Grok Build', 'Scan only', 'Settings are left alone']]
    return [div('settings', div('',
      div('section', span('cap', 'Switching'), div('card', row('Single-skill plugin takeover', 'Switch an installed plugin off when a profile holds one of its skills on its own.', switcher(setting, 'Single-skill plugin takeover', () => void run(() => request('packdeck.setting', { enabled: !setting })))))),
      div('section', span('cap', 'Agents'), div('card', el('table', { class: 'table' }, el('tbody', null, ...agents.map(([name, level, step]) => el('tr', null, el('td', null, el('b', null, name)), el('td', null, badge(level, level === 'Full' ? 'ok' : 'warn')), el('td', { class: 'sub' }, step))))))),
      div('section', span('cap', 'Diagnostics'), div('card', row('Skill fingerprints', 'Compare file hashes across the agents\' skill folders.', button(state.fingerprints ? 'Hide' : 'Inspect', () => { if (state.fingerprints) { state.fingerprints = null; render() } else void run(async () => { state.fingerprints = await request('packdeck.fingerprint') }) }, { class: 'btn sm', 'aria-label': state.fingerprints ? 'Hide skill fingerprints' : 'Inspect skill fingerprints', 'data-focus-key': 'fingerprints' })), state.fingerprints ? el('pre', { class: 'fingerprints' }, JSON.stringify(state.fingerprints, null, 2)) : null)),
      div('section', span('cap', 'Danger zone'), div('card danger', row('Restore agent settings', 'Turns profiles off, releases skill switches and puts back the settings Packdeck changed. Your library stays.', ...(state.confirmRestore ? [button('Confirm restore', () => void run(async () => { const result = await request('packdeck.restore'); state.confirmRestore = false; return result }), { class: 'btn danger sm' }), button('Cancel', () => { state.confirmRestore = false; render() }, { class: 'btn sm' })] : [button('Restore settings', () => { state.confirmRestore = true; render() }, { class: 'btn danger sm' })]))))))]
  }

  function messages() {
    const box = $('messages')
    // Redrawing unchanged notices would announce them again, so they are rebuilt only when their content changes;
    // their buttons still follow the busy state, or a notice drawn during a request would keep its buttons disabled.
    const key = JSON.stringify([state.error, state.notice, state.reload, clashes()])
    if (box.dataset.content !== key) {
      box.dataset.content = key; box.replaceChildren()
      if (state.error) box.append(div('notice error', icon('warn'), span('text', state.error), div('actions', iconButton('x', 'Dismiss error', () => { state.error = ''; render() }, { small: true, size: 12 }))))
      const groups = new Map()
      for (const clash of clashes()) { const key = clash.profiles.join('\n'); groups.set(key, [...(groups.get(key) || []), clash]) }
      for (const group of groups.values()) {
        const names = group.map(c => c.name).join(', '), where = group[0].profiles
        box.append(div('notice warn', icon('warn'), span('text', el('b', null, `Skill ${group.length === 1 ? 'clash' : 'clashes'}: ${names}`), ` ${group.length === 1 ? 'is' : 'are'} on in ${where.slice(0, -1).join(', ')}${where.length > 1 ? ' and ' : ''}${where[where.length - 1]}. Agents load only one of them.`), div('actions', button('Inspect', () => { state.reader = null; state.view = 'profiles'; state.selected = state.target = where[0]; render() }, { class: 'btn sm', 'aria-label': `Inspect ${where[0]}` }))))
      }
      if (state.reload.length) box.append(div('notice info', icon('info'), span('lead', 'Reload to pick up the change:'), span('chips', ...state.reload.map(r => el('span', { class: 'chip', title: r.step }, r.agent, ' ', el('small', null, shortStep(r.step))))), div('actions', iconButton('x', 'Dismiss reload notice', () => { state.reload = []; render() }, { small: true, size: 12 }))))
      if (state.notice) box.append(div('notice', icon('info'), span('text', state.notice), div('actions', iconButton('x', 'Dismiss notice', () => { state.notice = ''; render() }, { small: true, size: 12 }))))
    }
    for (const node of box.querySelectorAll('button')) node.disabled = state.busy
  }

  // Every render replaces the panes, so each scrolling pane keeps its position while it shows the same thing; a pane
  // showing another view, profile, pack, skill or file starts at the top.
  const SCROLLERS = ['.rows', '.detail', '.meta', '.doc-scroll', '.settings', '.fingerprints']
  // listShows names the rows the list holds, so a new search or filter starts the list at the top.
  let scrollShown = {}, listShows = ''
  function scrollShows() {
    const view = state.reader ? `reader:${state.reader.pack}\n${state.reader.skill}` : state.view
    const item = state.reader ? state.file : state.view === 'profiles' ? state.selected : state.view === 'library' ? state.pack : ''
    return { '.rows': `${view}\n${listShows}`, '.detail': `${view}\n${item}`, '.meta': view, '.doc-scroll': `${view}\n${item}`, '.settings': view, '.fingerprints': view }
  }
  let pendingFocus = null
  function render() {
    const app = $('app'), activeElement = document.activeElement
    const focused = activeElement?.dataset?.focusKey || activeElement?.id
    const start = activeElement?.selectionStart, end = activeElement?.selectionEnd
    if (focused && app.contains(activeElement)) pendingFocus = { key: focused, start, end }
    sidebar()
    $('top').replaceChildren(...top())
    $('add-form').replaceChildren(...addForm())
    messages()
    const content = $('content'), before = scrollShown, scrolled = SCROLLERS.map(selector => content.querySelector(selector)?.scrollTop ?? 0)
    wanted = []; cells = new Map()
    content.replaceChildren(...(state.reader ? readerView() : state.view === 'profiles' ? profileView() : state.view === 'library' ? libraryView() : settingsView()).filter(Boolean))
    scrollShown = scrollShows()
    SCROLLERS.forEach((selector, i) => { const node = content.querySelector(selector); if (node && scrolled[i] && before[selector] === scrollShown[selector]) node.scrollTop = scrolled[i] })
    const occurrences = new Map()
    for (const node of app.querySelectorAll('button, input, select')) {
      if (node.id || node.dataset.focusKey) continue
      const name = `${node.tagName}:${node.getAttribute('aria-label') || node.textContent}`
      const n = occurrences.get(name) || 0; occurrences.set(name, n + 1)
      node.dataset.focusKey = `${name}:${n}`
    }
    if (pendingFocus) {
      const node = [...app.querySelectorAll('button, input, select')].find(item => item.id === pendingFocus.key || item.dataset.focusKey === pendingFocus.key)
      if (node && !node.disabled) {
        node.focus({ preventScroll: true }); if (typeof pendingFocus.start === 'number' && typeof node.setSelectionRange === 'function') node.setSelectionRange(pendingFocus.start, pendingFocus.end)
        pendingFocus = null
      } else if (!state.busy) pendingFocus = null
    }
  }
  render(); void run(async () => undefined)
})()
