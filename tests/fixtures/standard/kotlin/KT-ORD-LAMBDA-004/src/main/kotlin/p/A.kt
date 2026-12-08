package p
fun helper() {}
fun run(): Runnable = Runnable { helper() }
