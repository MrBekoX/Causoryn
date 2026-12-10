class Service:
    def run_job(self):
        return self.step()

    def step(self):
        return 1

def drive():
    Service().run_job()
