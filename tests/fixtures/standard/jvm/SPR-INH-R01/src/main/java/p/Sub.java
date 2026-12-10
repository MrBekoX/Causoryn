package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class Sub extends Base {
  public String find(Long id) { return ""; }
}
