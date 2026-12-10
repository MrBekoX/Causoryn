package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a4")
public class A4 {
  @Q2(produces = "text/plain")
  public String h() { return ""; }
}
