import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./src/**/*.{ts,tsx}'],
  // The app's theme switch sets [data-theme='dark'] (it can differ from the
  // OS); the default 'media' would make dark: (used in components/charts)
  // follow the OS instead.
  darkMode: ['selector', "[data-theme='dark']"],
  theme: {
    extend: {
      // Theme-varying colors read the RGB-triplet CSS variables defined in
      // globals.css (:root + [data-theme='dark']) — that indirection is what
      // makes dark mode work for Tailwind-styled elements. The
      // `rgb(var(--x) / <alpha-value>)` form keeps opacity modifiers
      // (bg-card-active/30) compiling correctly. Only genuinely
      // theme-invariant colors (the pinned-dark hero, the green
      // service dot) stay literal hex.
      colors: {
        page: 'rgb(var(--fl-page) / <alpha-value>)',
        card: 'rgb(var(--fl-card) / <alpha-value>)',
        'card-header': 'rgb(var(--fl-card-header) / <alpha-value>)',
        'card-alt': 'rgb(var(--fl-card-alt) / <alpha-value>)',
        'card-active': 'rgb(var(--fl-card-active) / <alpha-value>)',
        hero: '#1a1a1a',
        // The brand accent. layout.tsx injects --brand-accent(-light) from
        // brand.json at run time, so one build can be re-branded.
        accent: {
          DEFAULT: 'rgb(var(--brand-accent) / <alpha-value>)',
          light: 'rgb(var(--brand-accent-light) / <alpha-value>)',
          blue: 'rgb(var(--brand-accent) / <alpha-value>)',
          red: '#dc2626',
        },
        bg: {
          base: 'rgb(var(--fl-card) / <alpha-value>)',
          secondary: 'rgb(var(--fl-card-header) / <alpha-value>)',
          tertiary: 'rgb(var(--fl-card-active) / <alpha-value>)',
          elevated: 'rgb(var(--fl-card-alt) / <alpha-value>)',
        },
        text: {
          primary: 'rgb(var(--fl-ink) / <alpha-value>)',
          muted: 'rgb(var(--fl-ink-hint) / <alpha-value>)',
        },
        border: {
          DEFAULT: 'rgb(var(--fl-border) / <alpha-value>)',
          card: 'rgb(var(--fl-border-card) / <alpha-value>)',
          light: 'rgb(var(--fl-border-light) / <alpha-value>)',
          input: 'rgb(var(--fl-border-input) / <alpha-value>)',
          focus: 'rgb(var(--fl-border-focus) / <alpha-value>)',
        },
        ink: {
          DEFAULT: 'rgb(var(--fl-ink) / <alpha-value>)',
          label: 'rgb(var(--fl-ink-label) / <alpha-value>)',
          hint: 'rgb(var(--fl-ink-hint) / <alpha-value>)',
          muted: 'rgb(var(--fl-ink-muted) / <alpha-value>)',
          ghost: 'rgb(var(--fl-ink-ghost) / <alpha-value>)',
          light: 'rgb(var(--fl-ink-light) / <alpha-value>)',
          blue: 'rgb(var(--brand-accent) / <alpha-value>)',
          red: 'rgb(var(--fl-err) / <alpha-value>)',
        },
        status: {
          ok: 'rgb(var(--fl-ok) / <alpha-value>)',
          'ok-bg': 'rgb(var(--fl-ok-bg) / <alpha-value>)',
          'ok-border': 'rgb(var(--fl-ok-border) / <alpha-value>)',
          err: 'rgb(var(--fl-err) / <alpha-value>)',
          'err-bg': 'rgb(var(--fl-err-bg) / <alpha-value>)',
          'err-border': 'rgb(var(--fl-err-border) / <alpha-value>)',
          fail: 'rgb(var(--fl-err) / <alpha-value>)',
          warn: 'rgb(var(--fl-warn) / <alpha-value>)',
          'warn-bg': 'rgb(var(--fl-warn-bg) / <alpha-value>)',
          info: 'rgb(var(--fl-info) / <alpha-value>)',
          'info-bg': 'rgb(var(--fl-info-bg) / <alpha-value>)',
          dot: '#16a34a',
        },
        // bklit charts (components/charts): the Tailwind-4 theme colors they use.
        foreground: 'var(--foreground)',
        muted: 'color-mix(in oklab, var(--muted) calc(<alpha-value> * 100%), transparent)',
        chart: {
          label: 'var(--chart-label)',
          'tooltip-background': 'var(--chart-tooltip-background)',
          'tooltip-foreground': 'var(--chart-tooltip-foreground)',
          'tooltip-muted': 'var(--chart-tooltip-muted)',
          'line-primary': 'var(--chart-line-primary)',
          'line-secondary': 'var(--chart-line-secondary)',
        },
        bar: {
          1: 'rgb(var(--fl-bar-1) / <alpha-value>)',
          2: 'rgb(var(--fl-bar-2) / <alpha-value>)',
          3: 'rgb(var(--fl-bar-3) / <alpha-value>)',
          4: 'rgb(var(--fl-bar-4) / <alpha-value>)',
          5: 'rgb(var(--fl-bar-5) / <alpha-value>)',
          6: 'rgb(var(--fl-bar-6) / <alpha-value>)',
        },
      },
      fontFamily: {
        sans: ['-apple-system', 'BlinkMacSystemFont', 'Helvetica Neue', 'sans-serif'],
        mono: ['SF Mono', 'Monaco', 'Cascadia Code', 'monospace'],
      },
      borderRadius: {
        card: '6px',
        input: '4px',
        btn: '4px',
        badge: '3px',
        modal: '8px',
      },
      fontSize: {
        'page-title': ['18px', { lineHeight: '1.3', fontWeight: '600' }],
        'section-title': ['15px', { lineHeight: '1.3', fontWeight: '600' }],
        'body': ['13px', { lineHeight: '1.5', fontWeight: '400' }],
        'body-sm': ['12px', { lineHeight: '1.5', fontWeight: '400' }],
        'label': ['10px', { lineHeight: '1.2', fontWeight: '600', letterSpacing: '0.8px' }],
        'badge': ['9px', { lineHeight: '1.2', fontWeight: '600', letterSpacing: '0.5px' }],
        'code': ['11px', { lineHeight: '1.5', fontWeight: '400' }],
        'kpi-hero': ['34px', { lineHeight: '1.1', fontWeight: '700' }],
        'kpi-primary': ['24px', { lineHeight: '1.1', fontWeight: '700' }],
        'kpi-secondary': ['18px', { lineHeight: '1.2', fontWeight: '600' }],
      },
      animation: {
        'subtle-pulse': 'subtlePulse 2s ease-in-out infinite',
        'slide-in': 'slideIn 0.3s ease-out',
        'fade-in': 'fadeIn 0.4s ease-out',
        'slide-up': 'slideUp 0.4s ease-out',
      },
      keyframes: {
        subtlePulse: {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.6' },
        },
        slideIn: {
          '0%': { opacity: '0', transform: 'translateY(-8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        slideUp: {
          '0%': { opacity: '0', transform: 'translateY(8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
      },
    },
  },
  plugins: [],
};

export default config;
