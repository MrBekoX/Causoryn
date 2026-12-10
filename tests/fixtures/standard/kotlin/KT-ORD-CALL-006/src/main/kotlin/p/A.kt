package p
fun helper(x: Int) = x
fun run(xs: List<Int>) = xs.map(::helper)
