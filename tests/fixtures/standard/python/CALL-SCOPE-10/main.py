def plugin():
    return "default"

def other_plugin():
    return "other"

def install():
    global plugin
    plugin = other_plugin

def use():
    return plugin()

def drive():
    install()
    use()
