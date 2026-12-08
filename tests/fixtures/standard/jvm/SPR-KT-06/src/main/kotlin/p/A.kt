package p
import org.springframework.web.bind.annotation.*

@RestController
class A {
  companion object { const val BASE = "/api" }
  @GetMapping("$BASE/x") fun x(): String = ""
}
