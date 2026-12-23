# The fake machine for test/self-restart-guard.test.mjs (#122): systemd, the companion and the clock. One scenario comes in as
# JSON on stdin, the outcome goes out as JSON. Time only moves when the guard sleeps, so a busy server changes nothing.
import importlib.machinery, importlib.util, json, os, signal, sys

loader = importlib.machinery.SourceFileLoader('guard', os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'ops', 'server-actions', 'cchan-companion-restart'))
sys.dont_write_bytecode = True
guard = importlib.util.module_from_spec(importlib.util.spec_from_loader('guard', loader))
loader.exec_module(guard)
guard.as_owner = lambda conf, work, *args: guard.result(guard.outcome(work, *args))  # no process per look; the command line tests use the real one


def fsync(fd):  # no real one: the tests cut power only in the story
    if fd in unwritten:
        unwritten.discard(fd)
        raise OSError(guard.errno.ENOSPC, 'full')


unwritten = set()
guard.os.fsync = fsync

JOB = '0f8fad5b-d9cb-469f-a165-70867728950%s'


machine = None
real_write = guard.write_file
real_take_space = guard.take_space


def write_file(path, *args):
    """The event `fault`: 'full' means no space for a new file, 'broken' that state.json cannot be written at all."""
    if machine and machine.fault == 'full':
        raise OSError(guard.errno.ENOSPC, 'full')
    if machine and machine.fault == 'broken' and path.endswith('state.json'):
        raise OSError(guard.errno.EIO, 'broken')
    if machine and path.endswith(machine.plan.get('kill_arm_at', '-')):
        del machine.plan['kill_arm_at']
        raise Cut()
    if machine and path.endswith('status.json') and guard.FINAL.count(json.loads(guard.base64.b64decode(args[0]))['state']):
        if machine.plan.get('final_status_fails', 0) > 0:
            machine.plan['final_status_fails'] -= 1
            raise OSError(guard.errno.EIO, 'broken')
        if machine.plan.pop('cut_before_final_status', None):
            raise Cut()
    return real_write(path, *args)


guard.write_file = write_file


def needs_space(name):
    """The fault 'disk': the file calls themselves fail, after `room` more of them, wherever the guard makes them. Writing in place still works.
    'disk late': a new file can be made, but its content does not fit."""
    real = getattr(os, name)

    def call(path, *args, **options):
        new = name != 'open' or (args[0] & os.O_CREAT and not os.path.lexists(path))
        if new and machine and machine.fault in ('disk', 'disk late') and not (name == 'mkdir' and os.path.lexists(path)):
            if machine.room <= 0 and name == 'open' and machine.fault == 'disk late':
                fd = real(path, *args, **options)
                unwritten.add(fd)
                return fd
            if machine.room <= 0:
                raise OSError(guard.errno.ENOSPC, 'full')
            machine.room -= 1
        return real(path, *args, **options)
    setattr(os, name, call)


for name in ('open', 'mkdir', 'symlink'):
    needs_space(name)


class Signalled(BaseException):
    """A signal whose default action ends the process (a closed terminal, a stop): the process ends here."""


def ends(number, _):
    raise Signalled(number)


def point(name):
    """The step's `signals` come at this moment of a restore by hand: {at: <moment>, names: ['HUP', 'TERM', ...]}, once."""
    plan = machine and machine.signals
    if plan and plan['at'] == name and not plan.get('done'):
        plan['done'] = True
        for each in plan['names']:
            os.kill(os.getpid(), getattr(signal, 'SIG' + each))


def spaced(files):
    point('check')
    return real_take_space(files)


def locked(*args):
    taken = real_take_lock(*args)
    point('lock')
    return taken


def unlocked(*args):
    dropped = real_drop_lock(*args)
    point('unlocked')
    return dropped


real_save, real_steps, real_begin = guard.Guard.save, guard.Guard.steps, guard.Guard.begin


def begun(self, started):
    point('before_lock')
    return real_begin(self, started)


def saved(self, state, /, **changes):
    noting = changes.get('state') == 'rolling_back'
    if noting:
        point('after_check')
    kept = real_save(self, state, **changes)
    if noting:
        point('noted')
    return kept


def stepped(self, state):
    point('released')
    if machine.signals:
        machine.signals['done'] = True  # the later lock drops are the restore's own end
    return real_steps(self, state)


real_take_lock, real_drop_lock = guard.take_lock, guard.drop_lock
guard.take_space, guard.take_lock, guard.drop_lock, guard.Guard.save, guard.Guard.steps, guard.Guard.begin = spaced, locked, unlocked, saved, stepped, begun


class Cut(BaseException):
    """The guard's process ends here: killed, or the server went down."""


class Fake:
    def __init__(self, conf, plan):
        self.conf, self.plan, self.clock, self.boots, self.run, self.calls = conf, plan, 1000.0, 1, 1, []
        self.running, self.events, self.codes, self.start = True, [], [], self.time()
        self.fault, self.room, self.signals = None, 0, None
        self.stamp()

    def time(self):
        return 1_800_000_000 + self.clock

    # Real files have the real time of the test; they count as older than the service unless the scenario edits them.
    def stamp(self):
        self.edited = False

    def now(self):
        return self.clock

    wall = time

    def boot(self):
        return 'boot-%d' % self.boots

    def service(self):
        return {'active': self.running, 'invocation': 'run-%d' % self.run, 'started': 0 if self.edited else 9e9}

    def files(self):
        return open(self.conf.files[1]).read()

    def works(self):
        """The companion is healthy unless its configuration says otherwise."""
        return self.running and 'dead' not in self.files() and not self.plan.get('never_healthy')

    def healthy(self):
        return self.works()

    def systemctl(self, *args):
        self.calls.append(' '.join(args))
        if args == ('restart', self.conf.unit):
            if self.plan.get('restart_fails', 0) > 0:
                self.plan['restart_fails'] -= 1
                return False, ''
            self.boot_companion()
            if self.plan.pop('lose_folder', None):
                shared = os.path.join(self.conf.data, 'self-restart')
                os.rename(shared, shared + '-lost')
                open(shared, 'w').close()
            if self.plan.get('cut_after_restart') == self.calls.count(self.calls[-1]):
                raise Cut()
        return self.plan.get('guard_starts', True) or args[-1] != self.conf.guard, ''

    def boot_companion(self):
        self.run += 1
        self.running, self.edited = True, False
        self.since = self.clock
        wake = guard.read_json(os.path.join(self.conf.data, 'self-restart', 'wake.json'))
        self.codes.append(wake and wake['code'])
        self.wake = wake

    def sleep(self, seconds):
        self.clock += seconds
        for event in list(self.plan.get('at', [])):
            if self.clock - getattr(self, 'since', 1e12) >= event['after'] and self.run >= event.get('run', 2):
                self.plan['at'].remove(event)
                self.happen(event)

    def happen(self, event):
        kind, folder = event['do'], os.path.join(self.conf.data, 'self-restart')
        if kind == 'crash':
            self.run += 1
        elif kind == 'stop':
            self.running = False
        elif kind == 'reboot':
            self.boots += 1
            self.clock = 5.0
            self.boot_companion()
            raise Cut()
        elif kind == 'fault':
            self.fault = event['fault']
        elif kind == 'kill_guard':
            raise Cut()
        elif kind == 'report':
            guard.share(folder, 'report.json', {'id': self.wake['id'], 'code': event['code']})
        elif kind == 'confirm':
            value = {'id': self.wake['id'], 'code': self.wake['code'], 'attempt': 'a%s' % event['after'], **event.get('with', {})}
            if event.get('reuse'):
                value['code'] = self.codes[0]
            guard.share(folder, 'confirm.json', value)


def main():
    global machine
    given = json.load(sys.stdin)
    conf = guard.Conf()
    for key, value in given['conf'].items():
        setattr(conf, key, value)
    conf.poll = 5
    out = []
    machine = Fake(conf, {})
    watched = guard.Guard(conf, machine)
    write = lambda path, text: open(path, 'w').write(text)
    for number, step in enumerate(given['steps']):
        machine.plan, machine.calls = step.get('plan', {}), []
        machine.clock += step.get('later', 0)
        machine.fault, machine.room = step.get('fault', machine.fault), step.get('room', 0)
        for path, text in step.get('edit', {}).items():
            write(path, text)
            machine.edited = True
        if step.get('unedited'):
            machine.edited = False
        result = {}
        try:
            if step['do'] == 'arm':
                try:
                    watched.arm(step.get('seconds', 180), JOB % format(number, 'x'))
                except Cut:
                    result['killed'] = True
                    if not any(call.startswith('start') for call in machine.calls):
                        raise SystemExit('killed with no unit to tidy up')
                machine.fault = 'full' if machine.plan.get('full_when_armed') else None
                for path, text in step.get('edit_after_arm', {}).items():
                    write(path, text)
                for _ in range(10):  # systemd starts the unit again after a crash or a boot
                    try:
                        watched = guard.Guard(conf, machine)
                        before = machine.clock
                        watched.drive()
                        break
                    except Cut:
                        result['cuts'] = result.get('cuts', 0) + 1
                        if machine.plan.get('stays_stopped'):  # `systemctl stop`, as a restore by hand does
                            break
            elif step['do'] == 'restore':
                watched.may_restore(step.get('old', False))
                watched = guard.Guard(conf, machine)
                if step.get('interrupt'):  # Ctrl-C or a closed terminal while the space is tried out
                    def interrupted(files):
                        raise KeyboardInterrupt()
                    guard.take_space = interrupted
                machine.signals = step.get('signals') and dict(step['signals'])
                for number in (signal.SIGHUP, signal.SIGTERM):  # what the default does: the process ends. `ignored`: as under nohup.
                    signal.signal(number, signal.SIG_IGN if signal.Signals(number).name[3:] in step.get('ignored', []) else ends)
                try:
                    watched.restore(machine.systemctl('restart', '--no-block', conf.guard)[0])  # as main() does
                except KeyboardInterrupt:
                    result['interrupted'] = True
                except Signalled as error:
                    result['signalled'] = signal.Signals(error.args[0]).name
                finally:
                    guard.take_space = spaced
                    machine.signals = None
                    for number in (signal.SIGHUP, signal.SIGTERM):
                        signal.signal(number, signal.SIG_DFL)
            elif step['do'] == 'deploy':  # another release, started by the release tool or by hand
                link = os.path.join(conf.release_root, 'current')
                os.unlink(link)
                os.symlink('releases/' + step['sha'], link)
                machine.boot_companion()
            elif step['do'] == 'drive':
                watched = guard.Guard(conf, machine)
                watched.drive()
        except guard.Refused as error:
            result['refused'], result['message'] = error.code, str(error)
        state = watched.load() or {}
        result.update(lock=os.path.lexists(os.path.join(conf.release_root, '.release-lock')), state=state.get('state'), reason=state.get('reason'), restarts=machine.calls.count('restart ' + conf.unit), calls=machine.calls,
                      waited=machine.clock - getattr(machine, 'since', machine.clock), config=machine.files(), codes=list(machine.codes))
        out.append(result)
    print(json.dumps(out))


main()
