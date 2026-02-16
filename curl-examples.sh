#!/bin/bash
# ============================================================================
# BLUEDART API CURL EXAMPLES
# ============================================================================

# Load credentials from .env
source .env 2>/dev/null

# ============================================================================
# SANDBOX MODE - Gateway API
# ============================================================================

echo "========================================"
echo "SANDBOX: Auth Request"
echo "========================================"
# Returns JWT token
curl -s -X GET "https://apigateway-sandbox.bluedart.com/in/transportation/token/v1/login" \
  -H "ClientID: ${BLUEDART_CLIENT_API_KEY}" \
  -H "clientSecret: ${BLUEDART_CLIENT_API_SECRET_KEY}"

echo -e "\n"

echo "========================================"
echo "SANDBOX: Transit Time Request"
echo "========================================"
# Replace <JWT_TOKEN> with token from auth response
# Note: Requires valid JWT token in header
curl -s -X POST "https://apigateway-sandbox.bluedart.com/in/transportation/transit/v1/GetDomesticTransitTimeForPinCodeandProduct" \
  -H "Content-Type: application/json" \
  -H "JWTToken: <JWT_TOKEN>" \
  -d '{
    "pPinCodeFrom": "122004",
    "pPinCodeTo": "110001",
    "pPudate": "/Date('$(date -d "+1 day" +%s)000')/",
    "pPickupTime": "16:00",
    "pProductCode": "A",
    "profile": {
      "LoginID": "'"${BLUEDART_LOGIN_ID:-GGN67657}"'",
      "LicenceKey": "'"${BLUEDART_SHIPPING_LICENCE_KEY}"'",
      "Api_type": "S"
    }
  }'

echo -e "\n"


echo "========================================"
echo "SANDBOX: Track Shipment (Gateway GET)"
echo "========================================"
# This uses the new format you found
curl -s -X GET "https://apigateway-sandbox.bluedart.com/in/transportation/tracking/v1?handler=tnt&action=custawbquery&loginid=${BLUEDART_LOGIN_ID:-GGN67657}&awb=awb&numbers=90404630573&format=json&lickey=${BLUEDART_TRACKING_LICENCE_KEY}&verno=1&scan=1" \
  -H "JWTToken: <JWT_TOKEN>"

echo -e "\n"

# ============================================================================
# PRODUCTION MODE - Tracking API (Official Documentation Method)
# ============================================================================

echo "========================================"
echo "PRODUCTION: Auth Request"
echo "========================================"
# Returns JWT token - use your Production ClientID and Secret
curl -s -X GET "https://apigateway.bluedart.com/in/transportation/token/v1/login" \
  -H "ClientID: ${BLUEDART_CLIENT_API_KEY}" \
  -H "clientSecret: ${BLUEDART_CLIENT_API_SECRET_KEY}"

echo -e "\n"

echo "========================================"
echo "PRODUCTION: Track Shipment (Gateway GET)"
echo "========================================"
# As per Documentation: Support ONLY GET call, query params, JWT in header.
# loginid: your authorized ID (e.g. GGN67657)
# numbers: comma separated AWBs
# lickey: your authorized Tracking License Key
# JWTToken: your token from step above
curl --location 'https://apigateway.bluedart.com/in/transportation/tracking/v1?handler=tnt&action=custawbquery&loginid=${BLUEDART_LOGIN_ID:-GGN67657}&awb=awb&numbers=90404630573&format=json&lickey=${BLUEDART_TRACKING_LICENCE_KEY}&verno=1&scan=1' \
  --header 'JWTToken: <JWT_TOKEN>'

echo -e "\n"

