package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/users")
public class A {
  @GetMapping("/{id}/orders/{orderId}") public String o() { return ""; }
}
