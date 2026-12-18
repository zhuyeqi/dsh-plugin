/**
 * Browser entry: settings section (watchlist).
 * tsdown wraps this file in window.__ModuleLoader__.load({ id, factory }).
 */
import { createElement as h } from 'react';
import { WatchlistPanel } from './client/sidebar';
import { en, zh } from './client/locales';

const NS = 'quote-cn';

interface QuoteClientContext {
  effect(callback: () => unknown, label?: string): void;
  locale: {
    /** DSH 0.2.x: dictionaries register per locale id (was `{ zh, en }` map). */
    register(namespace: string, locale: string, dict: Record<string, string>): () => void;
    bind(namespace: string): (key: string) => string;
  };
  slots: {
    inject(name: string, register: () => unknown): void;
    register(options: Record<string, unknown>, render: unknown): unknown;
  };
}

export const name = 'quote-cn';
export const inject = ['slots', 'locale'];

export function apply(ctx: QuoteClientContext) {
  ctx.effect(() => {
    const disposeZh = ctx.locale.register(NS, 'zh', zh);
    const disposeEn = ctx.locale.register(NS, 'en', en);
    return () => {
      disposeZh();
      disposeEn();
    };
  }, 'quote-cn: dictionaries');
  const t = ctx.locale.bind(NS);

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'quote-cn',
    order: 45,
    label: () => t('nav'),
    locale: NS,
  }, () => h(WatchlistPanel, { t })));
}
