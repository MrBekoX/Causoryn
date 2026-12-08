package p
fun helper() {}
fun run(xs: List<Int>) {
  xs.forEach { helper() }
}
