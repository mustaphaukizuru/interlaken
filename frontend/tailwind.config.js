/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      // Breakpoint system (docs/RESPONSIVE.md): xs 360 · sm 640 · md 768 · lg 1024 · xl 1280 · 2xl 1536
      screens: { xs: '360px' },
      colors: {
        // Nivel educativo palette (school instruction 2026-08-21)
        nivel: { preescolar: '#8ac6a4', primaria: '#f4436c', secundaria: '#f1c82f' },
        // The printed student ID (school template, 2026-11-22): navy band and
        // a deeper ink for type on the level colour (4.7:1 on Primaria pink,
        // where the template navy only reaches 3.2:1).
        credencial: { navy: '#013e52', ink: '#001f2c' },
        // `brand` remapped to the Interlaken purple scale so every existing
        // `brand-*` utility across the app rebrands automatically.
        brand: {
          50:  '#ede8f7',
          100: '#e7e2f7',
          200: '#d9cff0',
          300: '#b9a5e0',
          400: '#8f6fd0',
          500: '#5e3aad',
          600: '#401a8e',
          700: '#37167a',
          800: '#2c1163',
          900: '#1f0c47',
        },
        // ── Official logo colors (sampled from public/assets/logo-vertical.png) ──
        // GREEN = wordmark → primary/anchor. CORAL = tagline + clock hands + rule → warm accent.
        // PURPLE + PINK = clock accents (energetic secondary family). See frontend/BRAND.md.
        green: {
          50:  '#eef7e9',
          100: '#dcefd0',
          200: '#bce0a3',
          300: '#97cf73',
          400: '#6fbb46',
          500: '#47a028',   // wordmark green — primary anchor
          // Darkened from #3c8a20 (white text 4.33:1, live check 12-02 A9) to the AA face (4.91:1).
          600: '#38801e',
          700: '#316f1c',
          800: '#285a1a',
          900: '#224b18',
          DEFAULT: '#47a028',
          mid:    '#6fbb46',
          dark:   '#316f1c',
          bright: '#8bd15f',
          light:  '#eef7e9',
          // Interactive face: white labels pass AA (4.91:1); wordmark green (3.32:1)
          // stays decorative-only. Mirrors --green-strong.
          strong: '#38801e',
        },
        coral: {
          50:  '#fdecec',
          100: '#fbd5d3',
          200: '#f6aaa6',
          300: '#ef7a75',
          400: '#e64a44',
          500: '#dd2622',   // clock hands / tagline rule — warm accent
          600: '#c51d1a',
          700: '#a11816',
          800: '#841715',
          900: '#6d1614',
          DEFAULT: '#dd2622',
          dark:   '#c51d1a',
          light:  '#fdecec',
        },
        purple:  { DEFAULT: '#401a8e', mid: '#5e3aad', dark: '#4d22a8', light: '#ede8f7', xlight: '#e7e2f7' },
        // pink darkened (was #ef2558) and amber darkened (was #d97706) for WCAG AA;
        // mirrors --pink / --amber in index.css.
        pink:    { DEFAULT: '#e01a4e', dark: '#d81a49', hot: '#ec1f7f', light: '#fde8ed', soft: '#ff6a8e', pale: '#ff8fa8' },
        // amber.dark: amber text on an amber tint (6.2:1 on amber/10, A9); mirrors --amber-dark.
        amber:   { DEFAULT: '#b45309', bright: '#f5b300', dark: '#92400e' },
        dark:    { DEFAULT: '#080516', 2: '#0f0a24', 3: '#1a1035', card: '#2a2342' },
        // Match CSS tokens / BRAND.md — was #F1EFF8 and drifted from --cream.
        cream:   { DEFAULT: '#F5F4FA', 2: '#FAF9FD' },
        ink:     { DEFAULT: '#1A1130' },
        muted:   '#6E6885',
        // Darkened (was #9A93AE, 2.93:1) so caption text passes AA on white and cream.
        subtle:  '#6B6482',
        // Hairline borders / dividers (mirror --border / --border-2 in index.css)
        line:    '#ECEAF3',
        'line-2': '#EEEBF5',
        'nav-admisiones':  '#dd2622',
        'nav-circulares':  '#c84040',
        'nav-plataformas': '#47a028',
        'nav-galeria':     '#6b8c2e',
        'nav-contacto':    '#8b1a2e',
        // Status pairs (index.css): text-success / bg-success-bg …, status only.
        success: { DEFAULT: 'var(--success-fg)', bg: 'var(--success-bg)' },
        warning: { DEFAULT: 'var(--warning-fg)', bg: 'var(--warning-bg)' },
        danger:  { DEFAULT: 'var(--danger-fg)',  bg: 'var(--danger-bg)' },
        info:    { DEFAULT: 'var(--info-fg)',    bg: 'var(--info-bg)' },
      },
      fontFamily: {
        head: ['Poppins', 'sans-serif'],
        body: ['Inter', 'sans-serif'],
        sans: ['Inter', 'system-ui', 'sans-serif'],
      },
      // Fluid type scale — clamp() so display type shrinks gracefully on mobile.
      fontSize: {
        'fluid-sm':   'clamp(0.8125rem, 0.78rem + 0.16vw, 0.875rem)',
        'fluid-base': 'clamp(1rem, 0.96rem + 0.19vw, 1.0625rem)', // 16px floor on phones (no body text under 16px)
        'fluid-lg':   'clamp(1.0625rem, 1rem + 0.31vw, 1.25rem)',
        'fluid-xl':   'clamp(1.25rem, 1.1rem + 0.75vw, 1.5rem)',
        'fluid-2xl':  'clamp(1.5rem, 1.3rem + 1vw, 2rem)',
        'fluid-3xl':  'clamp(1.875rem, 1.5rem + 1.9vw, 2.75rem)',
        'fluid-4xl':  'clamp(2.25rem, 1.7rem + 2.7vw, 3.5rem)',
        'fluid-5xl':  'clamp(2.75rem, 1.9rem + 4.2vw, 4.75rem)',
      },
      // Shape (D1, 2026-11-21): two radii only, from the CSS tokens. `rounded-sm`
      // = controls (8px), `rounded-md` = surfaces (12px), `rounded-full` = badges,
      // avatars, switch thumbs and dots. The other names are DEPRECATED aliases
      // kept so stray classes (e.g. in stored CMS content) still land on the
      // scale; `npm run check:ui` keeps them out of src/.
      borderRadius: {
        DEFAULT: 'var(--radius-sm)',
        sm: 'var(--radius-sm)',
        md: 'var(--radius-md)',
        lg: 'var(--radius-sm)',
        xl: 'var(--radius-md)',
        '2xl': 'var(--radius-md)',
        '3xl': 'var(--radius-md)',
        xl2: 'var(--radius-md)',
        xl3: 'var(--radius-md)',
        xl4: 'var(--radius-md)',
      },
      // Layers (index.css --z-*): page < sticky < dropdown < drawer < modal < toast.
      zIndex: {
        raised: 'var(--z-raised)',
        sticky: 'var(--z-sticky)',
        header: 'var(--z-header)',
        dropdown: 'var(--z-dropdown)',
        drawer: 'var(--z-drawer)',
        modal: 'var(--z-modal)',
        toast: 'var(--z-toast)',
        overlay: 'var(--z-overlay)',
      },
      boxShadow: {
        raised: 'var(--shadow-raised)',
        card:   '0 1px 2px rgba(16,12,40,0.04), 0 4px 14px -10px rgba(64,26,142,0.10)',
        purple: '0 12px 28px -10px rgba(64,26,142,0.38)',
        pink:   '0 12px 28px -10px rgba(224,26,78,0.3)',
        green:  '0 12px 28px -10px rgba(71,160,40,0.32)',
        coral:  '0 12px 28px -10px rgba(221,38,34,0.3)',
      },
    },
  },
  plugins: [],
};
