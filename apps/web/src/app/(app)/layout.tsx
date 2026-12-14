'use client';

import { ArrowLeft, Bell, ChevronDown, LayoutGrid, PanelLeft, ChevronsLeft, ChevronsRight, LogOut, Menu, Moon, Repeat, ShieldCheck, Sun, User } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Avatar } from '@/components/avatar';
import { api } from '@/lib/api';
import { AppShell } from '@/components/app-shell';
import { GpsGate } from '@/components/gps-gate';
import { BRAND } from '@/lib/brand';
import { ADMIN_NAV, NAV, NAV_GROUP_ICONS, NAV_GROUPS, PLATFORM_ADMIN_PATHS } from '@/lib/nav';
import { SessionProvider, useSession } from '@/lib/session';
import { useAppMode } from '@/lib/app-mode';
import { clearTrackerBuffer } from '@/lib/tracking';
import { ApkDownload } from '@/components/apk-download';
import { GlobalSearch } from '@/components/global-search';


function safeStorage(op: 'get' | 'set', key: string, value?: string): string | null {
  try { if (op === 'set') { localStorage.setItem(key, value!); return value!; } return localStorage.getItem(key); } catch { return null; }
}

function Shell({ children }: { children: ReactNode }) {
  const { me, can, logout, reload } = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [menu, setMenu] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [logoFailed, setLogoFailed] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [bell, setBell] = useState(false);
  // menus abertos: lembrados neste navegador; o menu da página atual sempre abre
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  useEffect(() => { try { setOpenGroups(JSON.parse(safeStorage('get', 'dh-nav-open') ?? '{}')); } catch { setOpenGroups({}); } }, []);
  const bellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!bell) return;
    const onDown = (e: MouseEvent) => { if (!bellRef.current?.contains(e.target as Node)) setBell(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setBell(false); };
    document.addEventListener('mousedown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [bell]);

  useEffect(() => { setCollapsed(safeStorage('get', 'dh-collapsed') === '1'); setTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'); }, []);
  useEffect(() => { setOpen(false); setMenu(false); setBell(false); }, [pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false); };
    document.addEventListener('mousedown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [menu]);

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next; safeStorage('set', 'dh-theme', next); setTheme(next);
  }
  function toggleCollapsed() { const next = !collapsed; setCollapsed(next); safeStorage('set', 'dh-collapsed', next ? '1' : '0'); }

  // Só mostra o que o usuário pode acessar (o servidor reforça a mesma regra).
  const visible = NAV.filter((n) => can(n.permission));
  const visibleAdmin = ADMIN_NAV.filter((n) => can(n.permission));
  const toggleGroup = (g: string, now: boolean) => { const next = { ...openGroups, [g]: !now }; setOpenGroups(next); safeStorage('set', 'dh-nav-open', JSON.stringify(next)); };
  // conta de motorista (só confirma entregas): o GPS do aparelho é obrigatório
  const driverOnly = can('delivery.perform') && !can('routes.view');
  const launcher = me.user.navStyle === 'LAUNCHER';
  const atHome = pathname === '/inicio';
  async function changeStyle() {
    const next = launcher ? 'CLASSIC' : 'LAUNCHER';
    try { await api('/auth/profile', 'PATCH', { navStyle: next }); await reload(); router.push(next === 'LAUNCHER' ? '/inicio' : '/dashboard'); } catch { /* o perfil mostra o erro */ }
  }
  const current = pathname === '/administracao'
    ? { href: '/administracao', label: 'Portal administrativo', group: 'Administração' }
    : [...visible, ...visibleAdmin].sort((a, b) => b.href.length - a.href.length).find((n) => pathname === n.href || pathname.startsWith(n.href + '/') || (pathname === '/integracoes' && n.href === '/marketplaces'));
  const trialLeft = me.tenant?.status === 'TRIAL' && me.tenant.trialEndsAt ? Math.ceil((new Date(me.tenant.trialEndsAt).getTime() - Date.now()) / 86_400_000) : null;

  return (
    <div className={`shell ${collapsed ? 'collapsed' : ''} ${launcher ? 'launcher' : ''}`}>
      {open && !launcher && <div className="scrim" onClick={() => setOpen(false)} aria-hidden />}
      {!launcher && <aside className={`sidebar ${open ? 'open' : ''}`}>
        <div className="sidebar-head">
          {me.tenant!.logoVersion && !logoFailed ? (
            // Logotipo da empresa do tenant no lugar do nome/ícone do software (a versão na URL força atualizar após um novo envio).
            // eslint-disable-next-line @next/next/no-img-element
            <img className="tenant-logo" src={`/api/branding/logo?v=${me.tenant!.logoVersion}`} alt={me.tenant!.name} onError={() => setLogoFailed(true)} />
          ) : (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className="sys-logo full" src="/brand/logo.png" alt={BRAND.name} />
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className="sys-logo mini" src="/brand/icon.png" alt="" aria-hidden />
            </>
          )}
        </div>
        <div className="sidebar-scroll">
          <nav className="nav" aria-label="Navegação principal">
            {NAV_GROUPS.map((g) => {
              const items = visible.filter((n) => n.group === g);
              if (!items.length) return null;
              const single = items.length === 1; // menu com um só módulo vira link direto
              const hasCurrent = items.some((n) => n.href === current?.href);
              const isOpen = single || collapsed || hasCurrent || openGroups[g] === true;
              const GIcon = NAV_GROUP_ICONS[g];
              return (
                <div className={`nav-group ${isOpen ? 'is-open' : ''}`} key={g}>
                  {!single && (
                    <button type="button" className={`nav-head ${hasCurrent ? 'has-current' : ''}`} aria-expanded={isOpen} aria-controls={`nav-${g}`} title={collapsed ? g : undefined}
                      onClick={() => { if (collapsed) { toggleCollapsed(); return; } if (!hasCurrent) toggleGroup(g, isOpen); }}>
                      <GIcon className="ico" aria-hidden />
                      <span className="lbl">{g}</span>
                      <span className="count">{items.length}</span>
                      <ChevronDown className="chev" aria-hidden />
                    </button>
                  )}
                  <div id={`nav-${g}`} className={single ? '' : 'nav-sub'} hidden={!isOpen}>
                  {items.map((n) => {
                    const Icon = n.icon;
                    const active = current?.href === n.href;
                    return (
                      <Link key={n.href} href={n.href} className={active ? 'active' : ''} aria-current={active ? 'page' : undefined} title={collapsed ? n.label : undefined}>
                        <Icon className="ico" aria-hidden />
                        <span className="lbl">{n.label}</span>
                        {!n.implemented && <span className="soon">Fase {n.phase}</span>}
                      </Link>
                    );
                  })}
                  </div>
                </div>
              );
            })}
          </nav>
        </div>
        <div className="sidebar-foot">
          <button className="btn ghost sm icon collapse-btn" onClick={toggleCollapsed} aria-label={collapsed ? 'Expandir menu' : 'Recolher menu'} title={collapsed ? 'Expandir menu' : 'Recolher menu'}>
            {collapsed ? <ChevronsRight /> : <ChevronsLeft />}
          </button>
          <span className="who muted" style={{ fontSize: '0.78rem' }}>{me.tenant!.name}</span>
        </div>
      </aside>}

      <div className="main">
        <header className="topbar">
          {!launcher && <button className="btn ghost icon menu-btn" onClick={() => setOpen(!open)} aria-label="Abrir menu" aria-expanded={open}><Menu /></button>}
          {launcher && !atHome && <Link href="/inicio" className="btn primary back-home"><ArrowLeft aria-hidden />Voltar ao início</Link>}
          {launcher && atHome && (me.tenant!.logoVersion && !logoFailed
            // eslint-disable-next-line @next/next/no-img-element
            ? <img className="tenant-logo top-logo" src={`/api/branding/logo?v=${me.tenant!.logoVersion}`} alt={me.tenant!.name} onError={() => setLogoFailed(true)} />
            // eslint-disable-next-line @next/next/no-img-element
            : <img className="sys-logo full top-logo" src="/brand/logo.png" alt={BRAND.name} />)}
          <nav className="crumbs" aria-label="Você está em">
            <span className="hide-sm">{me.tenant!.name}</span>
            {current && <><span className="hide-sm" aria-hidden>/</span><span className="hide-sm">{current.group}</span><span className="hide-sm" aria-hidden>/</span><strong>{current.label}</strong></>}
          </nav>
          <span className="spacer" />
          <GlobalSearch />
          <ApkDownload />
          {trialLeft !== null && (can('tenant.manage') ? <Link href="/plano" className={`badge ${trialLeft <= 3 ? 'warn' : 'brand'} hide-sm`} style={{ textDecoration: 'none' }}>
            {trialLeft > 0 ? `Avaliação: ${trialLeft} dia(s)` : 'Avaliação encerrada'}
          </Link> : <span className={`badge ${trialLeft <= 3 ? 'warn' : 'brand'} hide-sm`}>{trialLeft > 0 ? `Avaliação: ${trialLeft} dia(s)` : 'Avaliação encerrada'}</span>)}
          <div className="menu-wrap" ref={bellRef}>
            <button className="btn ghost icon" onClick={() => setBell(!bell)} aria-haspopup="true" aria-expanded={bell} aria-label="Notificações" title="Notificações"><Bell /></button>
            {bell && (
              <div className="menu" role="dialog" aria-label="Notificações">
                <div className="menu-head"><strong>Notificações</strong><div className="muted" style={{ fontSize: '0.84rem', marginTop: 4 }}>Você não tem notificações no momento.</div></div>
              </div>
            )}
          </div>
          <button className="btn ghost icon" onClick={toggleTheme} aria-label={theme === 'dark' ? 'Usar tema claro' : 'Usar tema escuro'} title="Alternar tema">{theme === 'dark' ? <Sun /> : <Moon />}</button>
          <div className="menu-wrap" ref={menuRef}>
            <button className="btn ghost user-chip" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu}>
              <Avatar name={me.user.name} self version={me.user.avatarVersion} />
              <span className="who hide-sm">{me.user.name.split(' ')[0]}</span>
              <ChevronDown size={14} aria-hidden />
            </button>
            {menu && (
              <div className="menu" role="menu">
                <div className="menu-head">
                  <div className="row" style={{ gap: 10, alignItems: 'center' }}><Avatar name={me.user.name} self version={me.user.avatarVersion} size={40} /><strong>{me.user.name}</strong></div>
                  <div className="muted" style={{ fontSize: '0.8rem', overflowWrap: 'anywhere' }}>{me.user.email}</div>
                  <div style={{ marginTop: 6 }}><span className="badge">{me.role?.name}</span> {me.tenant!.plan && <span className="badge brand">{me.tenant!.plan}</span>}</div>
                </div>
                <button role="menuitem" onClick={() => router.push('/perfil')}><User />Meu perfil</button>
                <button role="menuitem" onClick={changeStyle}>{launcher ? <PanelLeft /> : <LayoutGrid />}{launcher ? 'Usar menu lateral (clássico)' : 'Usar início em blocos'}</button>
                <button role="menuitem" onClick={() => router.push('/seguranca')}><ShieldCheck />Segurança da conta</button>
                {visibleAdmin.length > 0 && <button role="menuitem" onClick={() => router.push('/administracao')}><ShieldCheck />Administração do tenant</button>}
                {me.platformAdmin && <button role="menuitem" onClick={() => router.push('/plataforma')}><ShieldCheck />Administração global</button>}
                {me.tenants.length > 1 && <button role="menuitem" onClick={() => router.push('/select-tenant')}><Repeat />Trocar empresa</button>}
                <button role="menuitem" onClick={() => { clearTrackerBuffer(); void logout(); }}><LogOut />Sair</button>
              </div>
            )}
          </div>
        </header>
        {me.support && <div className="support-banner"><strong>Modo suporte {me.support.allowWrite ? 'com escrita autorizada' : 'somente leitura'}</strong><span>Todo acesso está sendo auditado e expira automaticamente.</span><button className="btn sm" onClick={async () => { await api('/platform/support/exit', 'POST'); location.href = '/plataforma'; }}>Encerrar acesso</button></div>}
        <main className="content" id="conteudo">{driverOnly ? <GpsGate>{children}</GpsGate> : children}</main>
      </div>
    </div>
  );
}

function matchesArea(pathname: string, roots: string[]) {
  return roots.some((root) => pathname === root || pathname.startsWith(`${root}/`));
}

function AccessBoundary({ children }: { children: ReactNode }) {
  const { can, me } = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const adminItem = ADMIN_NAV.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));
  const deniedTenantAdmin = pathname === '/administracao'
    ? !ADMIN_NAV.some((item) => can(item.permission))
    : !!adminItem && !can(adminItem.permission);
  const deniedPlatformAdmin = matchesArea(pathname, PLATFORM_ADMIN_PATHS) && !me.platformAdmin;
  const denied = deniedTenantAdmin || deniedPlatformAdmin;
  useEffect(() => { if (denied) router.replace('/dashboard'); }, [denied, router]);
  if (denied) return <div className="center-screen muted">Você não tem permissão para acessar esta área.</div>;
  return children;
}

export default function AppLayout({ children }: { children: ReactNode }) {
  const app = useAppMode();
  return (
    <SessionProvider>
      <AccessBoundary>{app ? <AppShell>{children}</AppShell> : <Shell>{children}</Shell>}</AccessBoundary>
    </SessionProvider>
  );
}
