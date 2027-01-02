"""Emergency reset of a user's two-factor sign-in, from the server's shell — for when no admin can sign in (every admin lost
their phone and recovery codes, or the key in the secrets folder was lost):

    docker exec oikos python -m api.mfa_reset <username>

(with the name of your container: on Unraid it is Oikos)

Turns two-factor off for that user, forgets their trusted devices and signs them out; an admin sets it up again at the next
sign-in.
"""
import sys

from all_in_one import use_own_database

use_own_database()          # before the database modules, which read the settings when they are loaded

from database.queries import clear_user_mfa, get_user_by_username  # noqa: E402


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__.strip())
        return 2
    user = get_user_by_username(sys.argv[1])
    if not user:
        print(f"No user named {sys.argv[1]!r}.")
        return 1
    clear_user_mfa(user["users_id"])
    print(f"Two-factor sign-in reset for {user['username']}: it is set up again at the next sign-in"
          + (" (required for admins)." if user.get("role", "admin") == "admin" else "."))
    return 0


if __name__ == "__main__":
    sys.exit(main())
