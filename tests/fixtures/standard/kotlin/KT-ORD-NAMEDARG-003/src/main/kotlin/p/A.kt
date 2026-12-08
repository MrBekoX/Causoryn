package p
fun total(vararg xs: Int) = xs.sum()
fun run() { total(1, 2, 3); total() }
