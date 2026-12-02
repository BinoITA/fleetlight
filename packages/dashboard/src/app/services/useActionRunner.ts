'use client';

import { useCallback, useState } from 'react';
import type { ActionRequest, ActionResult } from '@fleetlight/shared';
import { usePasswordSession } from '@/components/PasswordModal';
import { useToast } from '@/components/Toast';

interface MachineInfo {
  id: string;
  name: string;
}

interface ActionInput {
  machine: MachineInfo;
  request: Omit<ActionRequest, 'password'>;
  requiresPassword: boolean;
  destructive?: boolean;
  confirmationLabel?: string;
  successMessage?: string;
  // Optional optimistic UI hooks. `optimisticPatch` runs before the request fires
  // (after any confirmation prompt). `rollback` runs on any failure path.
  optimisticPatch?: () => void;
  rollback?: () => void;
}

export function useActionRunner(onSuccess?: () => void) {
  const { getPassword, clearPassword } = usePasswordSession();
  const toast = useToast();
  const [runningKey, setRunningKey] = useState<string | null>(null);

  const run = useCallback(async (input: ActionInput): Promise<boolean> => {
    if (input.destructive) {
      const ok = window.confirm(
        input.confirmationLabel ||
          `Are you sure you want to ${input.request.action} ${input.request.target} on ${input.machine.name}?`,
      );
      if (!ok) return false;
    }

    const actionKey = `${input.machine.id}:${input.request.kind}:${input.request.target}:${input.request.action}`;
    setRunningKey(actionKey);

    let password: string | undefined;
    if (input.requiresPassword) {
      const pw = await getPassword(input.machine.id, input.machine.name);
      if (!pw) {
        setRunningKey(null);
        return false;
      }
      password = pw;
    }

    input.optimisticPatch?.();

    try {
      const res = await fetch(`/api/machines/${input.machine.id}/actions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input.request, password }),
      });

      const result: ActionResult = await res.json();

      if (result.ok) {
        toast.success(
          input.successMessage ||
            `${input.request.action} on ${input.request.target} succeeded`,
        );
        onSuccess?.();
        return true;
      }

      input.rollback?.();
      if (result.needsPassword) {
        clearPassword(input.machine.id);
        toast.error(`Wrong password for ${input.machine.name}`);
      } else {
        toast.error(result.error || `Action failed`);
      }
      return false;
    } catch (err) {
      input.rollback?.();
      toast.error(`Network error: ${(err as Error).message}`);
      return false;
    } finally {
      setRunningKey(null);
    }
  }, [getPassword, clearPassword, toast, onSuccess]);

  return { run, runningKey };
}

// Services that need sudo on Linux. Always for systemd. User-scope launchd doesn't.
export function actionRequiresPassword(
  os: 'linux' | 'darwin' | 'other',
  kind: 'service' | 'docker',
  scope?: 'system' | 'user',
): boolean {
  if (kind === 'docker') return false;
  if (os === 'linux') return true;
  if (os === 'darwin' && scope === 'system') return true;
  return false;
}
