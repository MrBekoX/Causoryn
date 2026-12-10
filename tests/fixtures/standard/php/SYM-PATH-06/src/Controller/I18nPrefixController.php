<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route(['en' => '/en', 'fr' => '/fr'])]
final class I18nPrefixController extends AbstractController
{
    #[Route('/about')]
    public function a(): Response
    {
        return new Response('a');
    }
}
