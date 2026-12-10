package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping({"/a"})
public class A {
  @GetMapping({"/b"}) public String b() { return ""; }
}
