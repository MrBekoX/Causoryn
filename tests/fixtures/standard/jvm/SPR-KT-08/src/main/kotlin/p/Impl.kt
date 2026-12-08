package p
import org.springframework.web.bind.annotation.*

@RestController
class Impl : Api {
  override fun x(): String = ""
}
