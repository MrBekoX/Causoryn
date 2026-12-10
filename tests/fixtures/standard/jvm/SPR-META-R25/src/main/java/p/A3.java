package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a3")
public class A3 {
  @L2("/x")
  public String h() { return ""; }
}
