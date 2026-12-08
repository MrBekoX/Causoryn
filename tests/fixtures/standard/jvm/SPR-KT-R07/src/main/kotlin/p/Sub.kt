package p

import org.springframework.web.bind.annotation.RestController

@RestController
class Sub : Base() {
    override fun s(id: String): String = "x"
    override fun i(id: kotlin.Int): String = "x"
    override fun m(m: kotlin.collections.Map<String, String>): String = "x"
    override fun e(m: Map.Entry<String, String>): String = "x"
    override fun u(id: java.util.UUID): String = "x"
    override fun n(id: String?): String = "x"
    fun l(id: Int): String = "x"
    override fun a(id: ArrayList<String>): String = "x"
}
