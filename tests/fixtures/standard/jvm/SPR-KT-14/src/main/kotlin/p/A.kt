package p
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping(A.BASE)
class A {
  companion object { const val BASE = "/c" }
  @GetMapping("/x") fun x(): String = ""
}
