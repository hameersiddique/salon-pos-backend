// Which branch a request may read from or write to.
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Actor } from './auth';

/** Branches a request reads from: the chosen one, or every branch the person may see. */
export const scopeOf = (actor: Actor): string[] => (actor.branch ? [actor.branch] : actor.branches.map((b) => b.id));

/** The branch a sale, closing, expense or stock change is recorded in. Must be one branch, and open. */
export function workingBranch(actor: Actor): string {
  if (!actor.branch) throw new BadRequestException('Choose a branch at the top of the screen first.');
  const branch = actor.branches.find((b) => b.id === actor.branch)!;
  if (!branch.active) throw new BadRequestException(`${branch.name} is closed. Choose an open branch at the top of the screen.`);
  return branch.id;
}

/**
 * Records from branches the person does not work at are treated as not there. One record can be opened from any of
 * their branches (a customer's history shows them all), while lists follow the branch chosen at the top.
 */
export function assertInScope(actor: Actor, branchId: string | null | undefined, what = 'Record') {
  if (branchId && !actor.branches.some((b) => b.id === branchId)) throw new NotFoundException(`${what} not found.`);
}
