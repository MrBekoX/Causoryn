package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @AdminGet("/x") public String x() { return ""; }
  @JsonGet("/y") public String y() { return ""; }
}
