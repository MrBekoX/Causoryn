package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/r")
public class A {
  @GetMapping("/g") public String g() { return ""; }
  @PostMapping("/p") public String p() { return ""; }
  @PutMapping("/u") public String u() { return ""; }
  @DeleteMapping("/d") public String d() { return ""; }
  @PatchMapping("/pa") public String pa() { return ""; }
}
