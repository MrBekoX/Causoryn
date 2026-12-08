package p;
import org.springframework.web.bind.annotation.GetMapping;
import q.Controller;

@Controller
public class A {
  @GetMapping("/b") public String b() { return ""; }
}
