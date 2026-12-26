import subprocess
import sys

import pytest


@pytest.mark.parametrize(('test_env', 'debug'), [('0', 'False'), ('1', 'True')])
def test_tracebacks_are_only_shown_in_the_test_environment(test_env, debug):
    # config reads the environment once, on import, so each case needs a process of its own
    result = subprocess.run(  # noqa: S603
        [sys.executable, '-c', 'import main; print(main.app.debug)'],
        env={'TEST_ENV': test_env},
        capture_output=True,
        text=True,
        check=True,
    )

    assert result.stdout.splitlines()[-1] == debug
