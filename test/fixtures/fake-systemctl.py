#!/usr/bin/python3 -I
# A systemctl for test/self-restart-signals.test.mjs (#137) that really starts and stops the guard's unit (`drive`) as a process. Like the real
# one it only passes a request on: that is finished by a process of its own, also when this one is killed. It works in the folder it lies in:
# conf.json (what the guard gets), run (the companion's starts), unit (the pid of `drive`), requests (what was passed on), and
# pause: {"verb": ..., "unit": ..., "when": "before" | "after"}: the next such call stops there, writes `reached` and goes on when `go` appears, and ends when the folder is gone.
import fcntl, json, os, signal, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
os.chdir(HERE)
verb, unit, conf = sys.argv[1], sys.argv[-1], json.load(open('conf.json'))


def alive(pid):
    try:
        return open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()[0] != 'Z'
    except (FileNotFoundError, ProcessLookupError):
        return False


def pause(when):
    try:
        plan = json.load(open('pause'))
    except FileNotFoundError:
        return
    if plan == {'verb': verb, 'unit': unit, 'when': when}:
        os.rename('pause', 'reached')
        while not os.path.exists('go'):
            if not os.path.isdir(HERE):  # the test is over and its folder is gone: nobody will write `go`
                os._exit(1)
            time.sleep(.01)


def act():
    if unit != conf['guard']:
        if verb == 'restart':
            open('run', 'a').write('x')
        return
    pid = int(open('unit').read()) if os.path.exists('unit') else 0
    if verb in ('stop', 'restart') and pid and alive(pid):
        os.kill(pid, signal.SIGTERM)
        while alive(pid):
            time.sleep(.005)
    if verb == 'restart' or verb == 'start' and not (pid and alive(pid)):
        child = subprocess.Popen([conf['script'], 'drive'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=open('journal', 'a'), start_new_session=True,
                                 env={'PATH': '/usr/bin:/bin', 'CCHAN_RESTART_TEST': json.dumps({key: value for key, value in conf.items() if key != 'script'})})
        open('unit.new', 'w').write(str(child.pid))
        os.rename('unit.new', 'unit')


if verb == 'show':
    print('ActiveState=active\nInvocationID=run-%d\nExecMainStartTimestampMonotonic=1' % os.path.getsize('run'))
    sys.exit()
pause('before')
queue = open('queue', 'w')
fcntl.flock(queue, fcntl.LOCK_EX)  # one request after the other, in the order they came
open('requests', 'a').write(' '.join(sys.argv[1:]) + '\n')
worker = os.fork()
if worker == 0:
    os.setsid()
    act()
    os._exit(0)
if '--no-block' not in sys.argv:
    os.waitpid(worker, 0)
queue.close()
pause('after')
