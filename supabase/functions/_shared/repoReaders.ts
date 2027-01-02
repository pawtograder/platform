/**
 * Whether the accounts that can read a repository are the people they were approved as.
 *
 * GitHub and Forgejo let somebody else take a login that its owner gave up, so a matching login proves nothing. The
 * provider's numeric account id never changes hands.
 */

/** Somebody who may read a repository. `accountId` is the provider's id for them, or null when none is recorded. */
export interface RepoReader {
  login: string;
  accountId: string | null;
}

/** Those whose account can't be told from one that took over their login. */
export function readersWithoutId(readers: RepoReader[]): string[] {
  return readers.filter((reader) => !reader.accountId).map((reader) => reader.login);
}

/** The logins among `accounts` that belong to a known person but are another account now. */
export function impostors(accounts: { login: string; id?: number | bigint }[], known: RepoReader[]): string[] {
  return accounts
    .filter(({ login, id }) =>
      known.some(
        (person) =>
          person.accountId && person.login.toLowerCase() === login.toLowerCase() && person.accountId !== String(id)
      )
    )
    .map(({ login }) => login);
}
