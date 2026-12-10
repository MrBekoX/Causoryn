package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a1")
public class A1 {
  @C1("/u")
  public String h() { return ""; }
}
