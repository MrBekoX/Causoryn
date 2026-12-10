package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @GetMapping("/") public String slash() { return ""; }
}
