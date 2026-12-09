def step():
    return "module"

def one():
    return 1

def run_all(steps):
    return [step() for step in steps]

def drive():
    run_all([one])
