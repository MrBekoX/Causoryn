package q;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;
@Target({ElementType.METHOD, ElementType.TYPE})
@Retention(RetentionPolicy.RUNTIME)
@RequestMapping(method = RequestMethod.GET)
public @interface Ann {
  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] value() default {};
  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] path() default {};
}
