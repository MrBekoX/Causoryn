def action():
    return "module"

def one():
    return 1

def apply():
    return (lambda action: action())(one)

def drive():
    apply()
