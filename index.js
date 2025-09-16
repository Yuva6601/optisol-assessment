require('dotenv').config()
const express = require('express')
const axios = require('axios')
const rateLimit = require('express-rate-limit')
const NodeCache = require('node-cache')


const app = express()
const port = process.env.PORT || 3000

const cache = new NodeCache({stdTTL:30})

const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    message:{ error: 'Too many requests, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
    console.log(`[${new Date().toISOString()}] Rate limit exceeded for IP: ${req.ip}`);
    res.status(429).json({ error: 'Too many requests, please try again later.' });
  }
})

// Circuit Breaker
class CircuitBreaker{
    constructor(){
        this.failureCount = 0;
        this.lastFailureTime = null;
        this.state = 'CLOSED';
        this.openTimeout = 60 * 1000; 
        this.failureThreshold = 3;
    }

    async execute(operation) {
        if (this.state === 'OPEN') {
        if (Date.now() - this.lastFailureTime > this.openTimeout) {
            this.state = 'HALF_OPEN';
            console.log(`[${new Date().toISOString()}] Circuit breaker transitioning to HALF_OPEN state`);
        } else {
            throw new Error('Circuit breaker is OPEN');
        }
        }

        try {
        const result = await operation();
        this.onSuccess();
        return result;
        } catch (error) {
        this.onFailure();
        throw error;
        }
    }

    onSuccess() {
        this.failureCount = 0;
        this.state = 'CLOSED';
    }

    onFailure() {
        this.failureCount++;
        this.lastFailureTime = Date.now();
        
        if (this.failureCount >= this.failureThreshold) {
        this.state = 'OPEN';
        console.log(`[${new Date().toISOString()}] Circuit breaker OPENED after ${this.failureCount} consecutive failures`);
        }
  }
  
}


const circuitBreaker = new CircuitBreaker();

// Retry logic
async function retryWithBackoff(operation, maxRetries = 3, baseDelay = 200) {
  let lastError;
  
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      
      if (attempt === maxRetries) {
        throw lastError;
      }
      
      const delay = baseDelay * Math.pow(2, attempt);
      console.log(`[${new Date().toISOString()}] Attempt ${attempt + 1} failed, retrying in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}


// External API call function
async function fetchWeatherData(city) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2000);
  
  try {
    const response = await axios.get(`https://postman-echo.com/get?city=${encodeURIComponent(city)}`, {
      signal: controller.signal,
      timeout: 2000
    });
    
    clearTimeout(timeoutId);
    return response.data;
  } catch (error) {
    clearTimeout(timeoutId);
    
    if (error.code === 'ECONNABORTED' || error.name === 'AbortError') {
      const timeoutError = new Error('Request timeout');
      timeoutError.isTimeout = true;
      throw timeoutError;
    }
    
    throw error;
  }
}



// Logging function
function logRequest(city, statusCode, cached = false, error = null) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    city: city,
    statusCode: statusCode,
    cached: cached
  };
  
  if (error) {
    logEntry.error = error.message;
  }
  
  console.log(JSON.stringify(logEntry));
}

app.get("/weather",limiter, async (req,res)=>{
    const {city} = req.query

    if (!city) {
        logRequest('', 400, false, new Error('City parameter is required'));
        return res.status(400).json({ error: 'City parameter is required' });
    }

    const cacheKey = `weather_${city.toLowerCase()}`;
  
    try {
        // Check cache
        const cachedData = cache.get(cacheKey);
        if (cachedData) {
        logRequest(city, 200, true);
        return res.json({
            data: cachedData,
            cached: true,
            timestamp: new Date().toISOString()
        });
        }
        
        // Execute API call through circuit breaker
        const weatherData = await circuitBreaker.execute(async () => {
        return await retryWithBackoff(() => fetchWeatherData(city));
        });
        
        // Cache the successful response
        cache.set(cacheKey, weatherData);
        
        logRequest(city, 200, false);
        res.json({
        data: weatherData,
        cached: false,
        timestamp: new Date().toISOString()
        });
        
    } catch (error) {
        if (error.message === 'Circuit breaker is OPEN') {
        logRequest(city, 503, false, error);
        return res.status(503).json({ 
            error: 'Service temporarily unavailable. Circuit breaker is open.' 
        });
        }
        
        if (error.isTimeout) {
        logRequest(city, 504, false, error);
        return res.status(504).json({ 
            error: 'Gateway timeout. External service took too long to respond.' 
        });
        }
        
        logRequest(city, 502, false, error);
        res.status(502).json({ 
        error: 'Bad gateway. Unable to fetch weather data.' 
        });
    }
})

// Default check (testing)
app.get("/", (req,res)=>{
    return res.json({status:true, message:"Application is working fine"})
})


// Health checkup
app.get("/health", (req,res)=>{
    return res.json({status:true, message:"Application health is fine"})
})


// Middleware
// Error Middleware
app.use((error, req, res, next) => {
  console.error(`[${new Date().toISOString()}] Unhandled error:`, error);
  res.status(500).json({ error: 'Internal server error' });
});


// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});


app.listen(port, ()=>{
    console.log(`[${new Date().toISOString()}] App is working fine on the port: ${port}`)
})



// Available Endpoints for testing
// http://localhost:3000/weather?city=London
// http://localhost:3000/
// http://localhost:3000/health

