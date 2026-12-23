import { makeOnWebhookSubscribe } from './webhook-subscribe.util';

describe('onWebhookSubscribe hardening', () => {
  const declaredRoutes = new Set(['chatwoot']);

  it('accepts a declared route without a warning', () => {
    const warn = jest.fn();
    const on = makeOnWebhookSubscribe({ pluginId: 'p', declaredRoutes, hasPermission: true, warn });

    on('chatwoot');
    on('chatwoot');

    expect(warn).not.toHaveBeenCalled();
  });

  it('warns at most once about undeclared routes so a flood is not a log-flood vector', () => {
    const warn = jest.fn();
    const on = makeOnWebhookSubscribe({ pluginId: 'p', declaredRoutes, hasPermission: true, warn });

    on('x');
    on('y');
    on('z');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('undeclared ingress route'),
      expect.objectContaining({ pluginId: 'p', route: 'x', action: 'sandbox_unknown_ingress_route' }),
    );
  });

  it('silently drops all routes when the manifest lacks webhook:ingress', () => {
    const warn = jest.fn();
    makeOnWebhookSubscribe({ pluginId: 'p', declaredRoutes, hasPermission: false, warn })('unknown');

    expect(warn).not.toHaveBeenCalled();
  });

  it('replaces non-string route DAGs and truncates oversized routes before logging', () => {
    let arrDag: unknown[] = ['x'];
    for (let i = 0; i < 30; i++) arrDag = [arrDag, arrDag];

    const warn1 = jest.fn();
    const on1 = makeOnWebhookSubscribe({ pluginId: 'p', declaredRoutes, hasPermission: true, warn: warn1 });
    const start = performance.now();
    on1(arrDag as unknown as string);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(warn1).toHaveBeenCalledWith(
      expect.stringContaining('undeclared ingress route'),
      expect.objectContaining({
        pluginId: 'p',
        route: '[non-string ingress route]',
        action: 'sandbox_unknown_ingress_route',
      }),
    );

    const warn2 = jest.fn();
    const on2 = makeOnWebhookSubscribe({ pluginId: 'p', declaredRoutes, hasPermission: true, warn: warn2 });
    on2('r'.repeat(5000));
    const loggedMeta = (warn2.mock.calls[0] as [string, { route: string }])[1];
    expect(typeof loggedMeta.route).toBe('string');
    expect(loggedMeta.route.length).toBeLessThan(2000);
    expect(loggedMeta.route).toContain('[truncated]');
  });
});
