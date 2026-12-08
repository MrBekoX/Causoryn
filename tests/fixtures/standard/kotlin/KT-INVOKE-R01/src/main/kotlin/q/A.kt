package q

object Log {
    fun d() {}
}

class C {
    companion object {
        val d: Log.() -> Unit = {}
    }

    fun run() {
        Log.d()
    }
}
