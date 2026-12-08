package p

object Log {
    fun d() {}
}

class C {
    val d: Log.() -> Unit = {}

    fun run() {
        Log.d()
    }
}
