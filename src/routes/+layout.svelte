<script lang="ts">
  import '@fontsource-variable/jetbrains-mono';
  import '@fontsource-variable/inter';
  import './layout.css';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import ArrowRightLeft from '@lucide/svelte/icons/arrow-right-left';
  import LayoutDashboard from '@lucide/svelte/icons/layout-dashboard';
  import List from '@lucide/svelte/icons/list';
  import LogOut from '@lucide/svelte/icons/log-out';
  import Percent from '@lucide/svelte/icons/percent';
  import Plus from '@lucide/svelte/icons/plus';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import Wallet from '@lucide/svelte/icons/wallet';
  import Zap from '@lucide/svelte/icons/zap';
  import favicon from '$lib/assets/favicon.svg';
  import { market, setMarketValue, toggleMarket } from '$lib/stores/market.svelte';
  import { setUnitValue, toggleUnit, unit } from '$lib/stores/unit.svelte';
  import type { LivePricePayload } from '$lib/types';
  import { formatUsd, formatUsdCompact } from '$lib/utils/display';
  import { formatInrCompact, formatRateInr } from '$lib/utils/money';
  import { formatRelative } from '$lib/utils/time';
  import type { Snippet } from 'svelte';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: Snippet } = $props();

  // Hydrate the global unit store once from the server-persisted setting —
  // deliberately non-reactive: later flips are client-driven via setUnitValue.
  // svelte-ignore state_referenced_locally
  unit.value = data.unit;
  // svelte-ignore state_referenced_locally
  market.value = data.market;

  const isLogin = $derived(page.url.pathname === '/login');
  const pathname = $derived(page.url.pathname);

  // --- live price ticker (poll every 5 min while visible) -----------------

  const POLL_MS = 5 * 60_000;
  let price = $state<LivePricePayload | null>(null);
  let priceError = $state(false);
  let now = $state(Math.floor(Date.now() / 1000));
  let lastFetch = 0;

  async function fetchPrice() {
    lastFetch = Date.now();
    try {
      const res = await fetch('/api/price');
      if (!res.ok) throw new Error(String(res.status));
      price = (await res.json()) as LivePricePayload;
      priceError = false;
    } catch {
      priceError = true;
    }
    now = Math.floor(Date.now() / 1000);
  }

  $effect(() => {
    if (isLogin) return;
    void fetchPrice();
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') void fetchPrice();
    }, POLL_MS);
    const tick = setInterval(() => (now = Math.floor(Date.now() / 1000)), 30_000);
    const onVis = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastFetch > POLL_MS)
        void fetchPrice();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
      document.removeEventListener('visibilitychange', onVis);
    };
  });

  // Switching market reloads the layout data once the choice is saved; the
  // ticker follows then, so it never shows the old market's price.
  // svelte-ignore state_referenced_locally
  let tickerMarket = data.market;
  $effect(() => {
    if (data.market === tickerMarket || isLogin) return;
    tickerMarket = data.market;
    void fetchPrice();
  });

  const priceAge = $derived(price ? Math.max(0, now - price.fetchedAt) : null);
  const priceStatus = $derived<'green' | 'amber' | 'red'>(
    price === null || priceError || price.stale || priceAge! >= 1800
      ? 'red'
      : priceAge! >= 600
        ? 'amber'
        : 'green'
  );
  const DOT: Record<'green' | 'amber' | 'red', string> = {
    green: 'bg-gain',
    amber: 'bg-accent',
    red: 'bg-loss'
  };

  // --- global keyboard map -------------------------------------------------

  let pendingG = false;
  let gTimer: ReturnType<typeof setTimeout> | undefined;
  let cheatsheetOpen = $state(false);

  const GOTO: Record<string, string> = $derived({
    d: '/',
    t: '/tx',
    w: '/wallets',
    x: '/tax',
    c: '/convert',
    ...(data.lightning ? { l: '/lightning' } : {})
  });

  function isEditable(el: EventTarget | null): boolean {
    return (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement ||
      // custom dropdowns own their own keys (arrows, type-ahead, Enter)
      (el instanceof Element && el.closest('[data-select]') != null) ||
      (el instanceof HTMLElement && el.isContentEditable)
    );
  }

  function onKeydown(e: KeyboardEvent) {
    if (isLogin) return;
    if (e.key === 'Escape') {
      if (cheatsheetOpen) {
        e.preventDefault();
        cheatsheetOpen = false;
      }
      return; // Esc always passes through to screens/inputs otherwise
    }
    if (isEditable(e.target)) return; // shortcuts suppressed in inputs (Cmd+Enter is the form's)
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Never navigate underneath an open dialog/confirm overlay.
    if (
      document.querySelector('dialog[open]') != null ||
      (e.target instanceof Element && e.target.closest('[role="dialog"], [role="alertdialog"]'))
    )
      return;

    if (pendingG) {
      pendingG = false;
      clearTimeout(gTimer);
      const target = GOTO[e.key.toLowerCase()];
      if (target) {
        e.preventDefault();
        void goto(target);
      }
      return;
    }

    switch (e.key) {
      case 'n':
        e.preventDefault();
        void goto('/tx/new');
        break;
      case 'g':
        pendingG = true;
        gTimer = setTimeout(() => (pendingG = false), 800);
        break;
      case 'u':
        e.preventDefault();
        toggleUnit();
        break;
      case 'm':
        e.preventDefault();
        toggleMarket();
        break;
      case '?':
        e.preventDefault();
        cheatsheetOpen = !cheatsheetOpen;
        break;
      case '/':
        if (pathname.startsWith('/tx')) {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent('ledger-search-focus'));
        }
        break;
    }
  }

  // --- nav -----------------------------------------------------------------

  // `tab: true` items fill the mobile bottom bar (four, around the + button);
  // the rest become icon links in the mobile top bar. The rail shows them all.
  const BASE_NAV = [
    {
      href: '/',
      label: 'Dashboard',
      icon: LayoutDashboard,
      tab: true,
      match: (p: string) => p === '/'
    },
    {
      href: '/tx',
      label: 'Transactions',
      icon: List,
      tab: true,
      match: (p: string) => p === '/tx' || p.startsWith('/tx/')
    },
    {
      href: '/wallets',
      label: 'Wallets',
      icon: Wallet,
      tab: true,
      match: (p: string) => p.startsWith('/wallets')
    },
    {
      href: '/tax',
      label: 'Tax',
      icon: Percent,
      tab: true,
      match: (p: string) => p.startsWith('/tax')
    },
    {
      href: '/convert',
      label: 'Convert',
      icon: ArrowRightLeft,
      tab: false,
      match: (p: string) => p.startsWith('/convert')
    },
    {
      href: '/settings',
      label: 'Settings',
      icon: SettingsIcon,
      tab: false,
      match: (p: string) => p.startsWith('/settings')
    }
  ];
  // The optional Lightning module gets a rail entry after Tax when configured.
  const LIGHTNING_NAV = {
    href: '/lightning',
    label: 'Lightning',
    icon: Zap,
    tab: false,
    match: (p: string) => p.startsWith('/lightning')
  };
  const NAV = $derived(
    data.lightning ? [...BASE_NAV.slice(0, 4), LIGHTNING_NAV, ...BASE_NAV.slice(4)] : BASE_NAV
  );
  const TAB_NAV = $derived(NAV.filter((i) => i.tab));
  const UTILITY_NAV = $derived(NAV.filter((i) => !i.tab));

  const SHORTCUTS: [string, string][] = $derived([
    ['n', 'New entry'],
    ['g d', 'Go to dashboard'],
    ['g t', 'Go to transactions'],
    ['g w', 'Go to wallets'],
    ['g x', 'Go to tax'],
    ...(data.lightning ? ([['g l', 'Go to Lightning']] as [string, string][]) : []),
    ['g c', 'Go to converter'],
    ['u', 'Flip sats / BTC'],
    ['m', 'Flip global / Indian market price'],
    ['/', 'Search ledger (on /tx)'],
    ['?', 'This cheatsheet'],
    ['esc', 'Close / cancel']
  ]);
</script>

<svelte:head><link rel="icon" href={favicon} /></svelte:head>
<svelte:window onkeydown={onKeydown} />

{#snippet ticker()}
  {#if price}
    <button
      type="button"
      class="flex min-w-0 items-center gap-2 rounded-md px-1 py-0.5 num text-xs transition-colors duration-100 hover:text-text"
      onclick={fetchPrice}
      title="{price.market === 'india'
        ? 'Indian market'
        : 'Global market'} · source: {price.source}"
      aria-label="live BTC price, {price.market === 'india'
        ? 'Indian'
        : 'global'} market — click to refresh"
    >
      <span class="size-1.5 shrink-0 rounded-full {DOT[priceStatus]}" aria-hidden="true"></span>
      {#if price.market === 'india'}
        <span class="shrink-0 rounded-[3px] border border-border px-1 text-[10px] text-muted"
          >IN</span
        >
      {/if}
      <span class="truncate sm:hidden">
        {formatInrCompact(Math.round(price.btcInr * 100))} · {formatUsdCompact(price.btcUsd)}
      </span>
      <span class="hidden truncate sm:inline">
        {formatRateInr(price.btcInr)} · {formatUsd(price.btcUsd)}
      </span>
      {#if priceStatus === 'amber' && priceAge != null}
        <span class="shrink-0 text-muted">{formatRelative(price.fetchedAt, now)}</span>
      {:else if priceStatus === 'red'}
        <span class="shrink-0 text-loss">
          Stale · {formatRelative(price.fetchedAt, now)} · retry
        </span>
      {/if}
    </button>
  {:else if priceError}
    <button
      type="button"
      class="flex items-center gap-2 rounded-md px-1 py-0.5 num text-xs text-loss transition-colors duration-100"
      onclick={fetchPrice}
    >
      <span class="size-1.5 rounded-full bg-loss" aria-hidden="true"></span>
      Price unavailable · retry
    </button>
  {:else}
    <span class="flex items-center gap-2 px-1 num text-xs text-muted" aria-hidden="true">
      <span class="size-1.5 rounded-full bg-border"></span>
      — — —
    </span>
  {/if}
{/snippet}

{#if isLogin}
  {@render children()}
{:else}
  <div class="min-h-svh">
    <!-- Desktop rail -->
    <aside
      class="fixed inset-y-0 left-0 z-40 hidden w-[200px] flex-col border-r border-border bg-bg px-3 py-4 lg:flex"
      aria-label="primary"
    >
      <p class="px-1 num text-[13px] font-medium tracking-wide text-muted">satbook</p>
      <a
        href="/tx/new"
        class="mt-4 flex w-full items-center justify-center gap-1.5 rounded-md bg-accent px-3 py-2 text-[13px] font-medium text-bg transition-opacity duration-100 hover:opacity-90"
      >
        <Plus size={14} strokeWidth={2} aria-hidden="true" />
        New entry
      </a>
      <nav class="mt-6 flex flex-col gap-0.5" aria-label="sections">
        {#each NAV as item (item.href)}
          <a
            href={item.href}
            aria-current={item.match(pathname) ? 'page' : undefined}
            class="flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px] transition-colors duration-100 {item.match(
              pathname
            )
              ? 'bg-surface-2 text-text'
              : 'text-muted hover:bg-surface hover:text-text'}"
          >
            <item.icon size={16} strokeWidth={1.5} class="shrink-0" aria-hidden="true" />
            {item.label}
            {#if item.href === '/lightning' && data.lightningPending > 0}
              <span
                class="ml-auto rounded-full bg-accent px-1.5 num text-[10px] leading-4 font-medium text-bg"
                title="{data.lightningPending} to review">{data.lightningPending}</span
              >
            {/if}
          </a>
        {/each}
      </nav>
    </aside>

    <div class="lg:pl-[200px]">
      <!-- Top bar: ticker · unit toggle · settings (mobile) · logout -->
      <header
        class="sticky top-0 z-30 flex h-12 items-center justify-between gap-3 border-b border-border bg-bg/95 px-4 backdrop-blur"
      >
        {@render ticker()}
        <div class="flex shrink-0 items-center gap-2">
          <div
            class="flex rounded-md border border-border p-0.5"
            role="group"
            aria-label="price market"
          >
            {#each [['global', 'Global', 'GL'], ['india', 'India', 'IN']] as const as [value, label, short] (value)}
              <button
                type="button"
                class="rounded-[4px] px-2 py-0.5 num text-[11px] transition-colors duration-100 {market.value ===
                value
                  ? 'bg-surface-2 text-text'
                  : 'text-muted hover:text-text'}"
                aria-pressed={market.value === value}
                title={value === 'india'
                  ? 'Value the portfolio at the Indian-exchange price (display only)'
                  : 'Value the portfolio at the global price'}
                onclick={() => setMarketValue(value)}
              >
                <span class="sm:hidden">{short}</span><span class="hidden sm:inline">{label}</span>
              </button>
            {/each}
          </div>
          <div
            class="hidden rounded-md border border-border p-0.5 sm:flex"
            role="group"
            aria-label="display unit"
          >
            <button
              type="button"
              class="rounded-[4px] px-2 py-0.5 num text-[11px] transition-colors duration-100 {unit.value ===
              'sats'
                ? 'bg-surface-2 text-text'
                : 'text-muted hover:text-text'}"
              aria-pressed={unit.value === 'sats'}
              onclick={() => setUnitValue('sats')}
            >
              sats
            </button>
            <button
              type="button"
              class="rounded-[4px] px-2 py-0.5 num text-[11px] transition-colors duration-100 {unit.value ===
              'btc'
                ? 'bg-surface-2 text-text'
                : 'text-muted hover:text-text'}"
              aria-pressed={unit.value === 'btc'}
              onclick={() => setUnitValue('btc')}
            >
              BTC
            </button>
          </div>
          {#each UTILITY_NAV as item (item.href)}
            <a
              href={item.href}
              aria-current={item.match(pathname) ? 'page' : undefined}
              class="rounded-md p-1.5 transition-colors duration-100 hover:text-text lg:hidden {item.match(
                pathname
              )
                ? 'text-text'
                : 'text-muted'}"
              aria-label={item.label}
            >
              <span class="relative block">
                <item.icon size={16} strokeWidth={1.5} aria-hidden="true" />
                {#if item.href === '/lightning' && data.lightningPending > 0}
                  <span class="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-accent"></span>
                {/if}
              </span>
            </a>
          {/each}
          <form method="POST" action="/logout">
            <button
              type="submit"
              class="rounded-md p-1.5 text-muted transition-colors duration-100 hover:text-text"
              title="Log out"
              aria-label="Log out"
            >
              <LogOut size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </form>
        </div>
      </header>

      <main class="mx-auto max-w-[1200px] px-4 py-6 pb-24 lg:pb-10">
        {@render children()}
      </main>
    </div>

    <!-- Mobile bottom tab bar -->
    <nav
      class="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden"
      aria-label="primary"
    >
      <div class="grid h-14 grid-cols-5 items-center">
        {#each TAB_NAV.slice(0, 2) as item (item.href)}
          <a
            href={item.href}
            aria-current={item.match(pathname) ? 'page' : undefined}
            class="flex h-full flex-col items-center justify-center gap-0.5 text-[10px] transition-colors duration-100 {item.match(
              pathname
            )
              ? 'text-text'
              : 'text-muted'}"
          >
            <item.icon size={16} strokeWidth={1.5} class="shrink-0" aria-hidden="true" />
            {item.label}
          </a>
        {/each}
        <div class="flex justify-center">
          <a
            href="/tx/new"
            class="-mt-6 flex size-12 items-center justify-center rounded-full bg-accent text-bg transition-opacity duration-100 hover:opacity-90"
            aria-label="New entry"
          >
            <Plus size={22} strokeWidth={2} aria-hidden="true" />
          </a>
        </div>
        {#each TAB_NAV.slice(2) as item (item.href)}
          <a
            href={item.href}
            aria-current={item.match(pathname) ? 'page' : undefined}
            class="flex h-full flex-col items-center justify-center gap-0.5 text-[10px] transition-colors duration-100 {item.match(
              pathname
            )
              ? 'text-text'
              : 'text-muted'}"
          >
            <item.icon size={16} strokeWidth={1.5} class="shrink-0" aria-hidden="true" />
            {item.label}
          </a>
        {/each}
      </div>
    </nav>
  </div>

  <!-- Shortcut cheatsheet overlay -->
  {#if cheatsheetOpen}
    <div class="fixed inset-0 z-50">
      <button
        type="button"
        class="absolute inset-0 bg-black/60"
        aria-label="Close shortcuts"
        onclick={() => (cheatsheetOpen = false)}
      ></button>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="keyboard shortcuts"
        class="absolute top-1/2 left-1/2 w-full max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-md border border-border bg-surface p-5"
      >
        <h2 class="label-caps">keyboard shortcuts</h2>
        <dl class="mt-4 space-y-2">
          {#each SHORTCUTS as [key, desc] (key)}
            <div class="flex items-center justify-between gap-4">
              <dt>
                <kbd
                  class="rounded border border-border bg-surface-2 px-1.5 py-0.5 num text-[11px]"
                >
                  {key}
                </kbd>
              </dt>
              <dd class="text-xs text-muted">{desc}</dd>
            </div>
          {/each}
        </dl>
      </div>
    </div>
  {/if}
{/if}
