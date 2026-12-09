def render():
    return "module"

def page():
    def render():
        return "nested"
    return render()

def drive():
    page()
