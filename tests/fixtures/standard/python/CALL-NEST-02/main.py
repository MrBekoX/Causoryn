import asyncio

async def fetch():
    return 1

async def work():
    return await fetch()

def drive():
    asyncio.run(work())
