def process():
    return "module"

class Worker:
    def process(self):
        return process()

def drive():
    Worker().process()
